import { closeSync, mkdirSync, openSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";

import { type OrderKey, compareOrder } from "../clock.js";
import { type Entry, prefixOf } from "../entry.js";
import {
  type KnownEntries,
  applyOrdered,
  isRebaseEntry,
  orderEntries,
  pendingEntries,
  readRebaseBody,
} from "../fold/fold.js";
import {
  type Conflict,
  type Flag,
  type FoldDump,
  type FoldStore,
  type Head,
  type RuleRegistry,
  type SqlRunner,
  type SqlValue,
  applyEntry,
} from "../fold/rules.js";
import { type BloomFilter, bloomMatcher } from "../bloom.js";
import { type Snapshot, coveredBy } from "../snapshot.js";
import { parseWriterId } from "../writer.js";
import { ENGINE_SCHEMA, ENGINE_TABLES, SCHEMA_VERSION } from "./schema.js";

export type ProjectionOptions = {
  /** SQLite file, or ":memory:". The file is derived state and may be deleted. */
  path: string;
  rules: RuleRegistry;
};

export type ApplyOutcome = {
  /** Entries applied by this call. */
  applied: number;
  /** Document keys that changed. */
  changedDocs: string[];
  /**
   * True when an entry could not be applied in place, because it orders below
   * something already folded. The projection then needs `rebuild`.
   */
  dirty: boolean;
};

export type SegmentProgress = {
  writer: string;
  seqStart: number;
  nextOffset: number;
  closed: boolean;
};

const BUSY_TIMEOUT_MS = 5000;
const MAX_FTS_TEXT = 64 * 1024;
const ZERO_KEY: OrderKey = { clock: 0, writer: "", seq: 0 };

type EntryRow = {
  id: string;
  clock: number;
  rebased_from: number | null;
};

/**
 * The log folded into SQLite: every entry, the current state per document,
 * heads, conflicts, flags, and whatever tables the rule sets add.
 *
 * Nothing is read from here that cannot be reproduced from the log. Entries
 * are applied in place when they order after everything already folded, with
 * the same step function a full fold uses; anything else marks the projection
 * dirty and the caller rebuilds it.
 */
export class Projection {
  private readonly path: string;
  private readonly rules: RuleRegistry;
  private db: DatabaseSync | null = null;
  private readonly statements = new Map<string, StatementSync>();
  private readonly changedDocs = new Set<string>();
  private readonly runner: SqlRunner;
  private readonly store: FoldStore;
  private readonly known: KnownEntries;
  /** The adopted snapshot's record of entries it folded in and dropped. */
  private dropped: { snapshotId: string | null; has: (id: string) => boolean } | null = null;

  constructor(options: ProjectionOptions) {
    this.path = options.path;
    this.rules = options.rules;
    this.runner = { run: (sql, ...params) => this.run(sql, ...params) };
    this.store = this.createFoldStore();
    const toKnown = (row: EntryRow | undefined) =>
      row === undefined
        ? undefined
        : { clock: row.clock, written: row.rebased_from ?? row.clock };
    this.known = {
      byId: (id) =>
        toKnown(this.get<EntryRow>("SELECT id, clock, rebased_from FROM entries WHERE id = ?", id)),
      byWriterSeq: (writer, seq) =>
        toKnown(
          this.get<EntryRow>(
            "SELECT id, clock, rebased_from FROM entries WHERE writer = ? AND seq = ?",
            writer,
            seq,
          ),
        ),
      rebased: (id) =>
        this.get<{ clock: number }>("SELECT clock FROM rebase_map WHERE entry_id = ?", id)?.clock,
    };
  }

  /** Open the database, creating or resetting it when the schema or rules changed. */
  open(): void {
    if (this.db !== null) {
      return;
    }
    if (this.path !== ":memory:") {
      mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
      // SQLite would create the file with the default mode. Create it first so
      // the index is as private as the log it mirrors.
      closeSync(openSync(this.path, "a", 0o600));
    }

    const db = new DatabaseSync(this.path);
    this.db = db;
    try {
      db.exec(`PRAGMA busy_timeout = ${BUSY_TIMEOUT_MS}`);
      if (this.path !== ":memory:") {
        db.exec("PRAGMA journal_mode = WAL");
        db.exec("PRAGMA synchronous = NORMAL");
      }

      this.transaction(() => {
        for (const statement of this.schema()) {
          db.exec(statement);
        }
        if (
          this.getMeta("schema_version") !== SCHEMA_VERSION ||
          this.getMeta("rules_version") !== this.rules.version
        ) {
          // State folded under another schema or other rules cannot be reused.
          this.clear();
          this.setMeta("schema_version", SCHEMA_VERSION);
          this.setMeta("rules_version", this.rules.version);
          this.setMeta("dirty", "1");
        }
      });
    } catch (error) {
      this.close();
      throw error;
    }
  }

  close(): void {
    this.statements.clear();
    this.db?.close();
    this.db = null;
  }

  /** Changes whenever another connection commits to this index. */
  dataVersion(): number {
    return this.get<{ data_version: number }>("PRAGMA data_version")!.data_version;
  }

  /** Publish a segment scan only if its view of the shared index is still current. */
  ifUnchanged<T>(version: number, update: () => T): T | undefined {
    return this.transaction(() => this.dataVersion() === version ? update() : undefined);
  }

  /** True when the projection must be rebuilt before it is read. */
  isDirty(): boolean {
    return this.getMeta("dirty") === "1";
  }

  markDirty(): void {
    this.setMeta("dirty", "1");
  }

  /** Key of the last entry folded. A new entry must order after it to apply in place. */
  lastKey(): OrderKey {
    const value = this.getMeta("last_key");

    return value === undefined ? ZERO_KEY : (JSON.parse(value) as OrderKey);
  }

  /** Highest clock folded so far. New entries are written above it. */
  frontier(): number {
    return Math.max(this.lastKey().clock, Number(this.getMeta("snapshot_clock") ?? 0));
  }

  /** Id of the snapshot the current state was built on, if any. */
  snapshotId(): string | null {
    return this.getMeta("snapshot_id") ?? null;
  }

  /** Clock and time of that snapshot. */
  snapshotInfo(): { id: string; clock: number; takenAt: string } | null {
    const id = this.getMeta("snapshot_id");

    return id === undefined
      ? null
      : {
          id,
          clock: Number(this.getMeta("snapshot_clock") ?? "0"),
          takenAt: this.getMeta("snapshot_taken_at") ?? "",
        };
  }

  /** A value the caller keeps in the index, such as which archives it has read. */
  note(key: string): string | undefined {
    return this.getMeta(`note:${key}`);
  }

  setNote(key: string, value: string): void {
    this.setMeta(`note:${key}`, value);
  }

  has(id: string): boolean {
    return this.get("SELECT 1 AS found FROM entries WHERE id = ?", id) !== undefined;
  }

  /** The clock an entry is ordered at, if it is known. */
  clockOf(id: string): number | undefined {
    return this.get<{ clock: number }>("SELECT clock FROM entries WHERE id = ?", id)?.clock;
  }

  head(target: string): Head | undefined {
    return this.store.getHead(target);
  }

  doc<T = unknown>(key: string): T | undefined {
    return this.store.getDoc(key) as T | undefined;
  }

  /**
   * Fold new entries in place. Entries already known are skipped. If any
   * entry orders at or below the last folded key, or moves an entry that is
   * already folded, nothing more is applied and the projection is marked
   * dirty.
   */
  apply(entries: readonly Entry[], progress: readonly SegmentProgress[] = []): ApplyOutcome {
    this.changedDocs.clear();

    return this.transaction(() => {
      this.recordProgress(progress);

      const fresh = dedupe(entries).filter((entry) => !this.has(entry.id));
      if (fresh.length === 0 || this.isDirty()) {
        if (fresh.length > 0) {
          this.bump("pending_refold_entries", fresh.length);
        }

        return { applied: 0, changedDocs: [], dirty: this.isDirty() };
      }

      if (fresh.some((entry) => isRebaseEntry(entry) && this.rebaseMovesFolded(entry))) {
        this.markDirty();
        this.bump("pending_refold_entries", fresh.length);

        return { applied: 0, changedDocs: [], dirty: true };
      }

      // Ordered against what is already folded, by the same rule a refold uses.
      const incoming = orderEntries(fresh, this.known);
      let last = this.lastKey();
      let applied = 0;

      for (const { entry, clock } of incoming) {
        const key = { clock, writer: entry.writer, seq: entry.seq };
        if (compareOrder(key, last) <= 0) {
          this.markDirty();
          break;
        }

        this.applyOne(entry, clock, false);
        last = key;
        applied += 1;
      }

      this.setMeta("last_key", JSON.stringify(last));
      if (this.isDirty()) {
        this.bump("pending_refold_entries", incoming.length - applied);
      }

      return { applied, changedDocs: [...this.changedDocs], dirty: this.isDirty() };
    });
  }

  /**
   * Refold from the snapshot (or from empty) plus every entry it does not
   * cover. `entries` must hold everything known that the snapshot does not
   * cover; covered entries are ignored.
   */
  rebuild(
    entries: Iterable<Entry>,
    snapshot: Snapshot | null,
    progress: readonly SegmentProgress[] = [],
  ): ApplyOutcome {
    this.changedDocs.clear();

    return this.transaction(() => {
      const refolds = Number(this.getMeta("refolds") ?? "0") + 1;
      this.clear();
      this.setMeta("schema_version", SCHEMA_VERSION);
      this.setMeta("rules_version", this.rules.version);
      this.setMeta("refolds", String(refolds));
      this.recordProgress(progress);

      this.dropped = null;
      if (snapshot !== null) {
        this.loadSnapshot(snapshot);
      }

      const ordered = orderEntries(pendingEntries(entries, snapshot));
      for (const item of ordered) {
        this.insertEntry(item.entry, item.clock, false);
        this.noteRebase(item.entry);
      }
      applyOrdered(this.store, this.rules, ordered, coveredBy(snapshot));
      this.run("DELETE FROM arrivals WHERE id NOT IN (SELECT id FROM entries)");

      const last = ordered[ordered.length - 1];
      this.setMeta(
        "last_key",
        JSON.stringify(
          last === undefined
            ? { ...ZERO_KEY, clock: snapshot?.clock ?? 0 }
            : { clock: last.clock, writer: last.entry.writer, seq: last.entry.seq },
        ),
      );
      this.setMeta("dirty", "0");

      return { applied: ordered.length, changedDocs: [...this.changedDocs], dirty: false };
    });
  }

  /** Segments already read, so the caller can skip or resume them. */
  segmentProgress(): Map<string, SegmentProgress> {
    const rows = this.all<{
      writer: string;
      seq_start: number;
      next_offset: number;
      closed: number;
    }>("SELECT writer, seq_start, next_offset, closed FROM segments");

    return new Map(
      rows.map((row) => [
        progressKey(row.writer, row.seq_start),
        {
          writer: row.writer,
          seqStart: row.seq_start,
          nextOffset: row.next_offset,
          closed: row.closed === 1,
        },
      ]),
    );
  }

  writerStamps(): Map<string, string> {
    return new Map(
      this.all<{ writer: string; stamp: string }>("SELECT writer, stamp FROM writer_stamps").map(
        (row) => [row.writer, row.stamp],
      ),
    );
  }

  setWriterStamps(stamps: ReadonlyMap<string, string>): void {
    this.transaction(() => {
      for (const [writer, stamp] of stamps) {
        this.run(
          "INSERT INTO writer_stamps(writer, stamp) VALUES (?, ?) " +
            "ON CONFLICT(writer) DO UPDATE SET stamp = excluded.stamp",
          writer,
          stamp,
        );
      }
    });
  }

  /** Fold state as a pure fold would report it. */
  foldDump(): FoldDump {
    return {
      heads: this.all<{ target: string; entry_id: string; clock: number }>(
        "SELECT target, entry_id, clock FROM heads ORDER BY target",
      ).map((row) => [row.target, row.entry_id, row.clock]),
      docs: this.all<{ key: string; value: string }>(
        "SELECT key, value FROM docs ORDER BY key",
      ).map((row) => [row.key, JSON.parse(row.value) as unknown]),
      conflicts: this.all<ConflictRow>(
        "SELECT entry_id, target, expected_base, actual_head, resolved_by FROM conflicts ORDER BY entry_id",
      ).map(toConflict),
      flags: this.all<FlagRow>(
        "SELECT entry_id, reason, detail FROM flags ORDER BY entry_id, reason",
      ).map(toFlag),
    };
  }

  /**
   * Everything derived, in a fixed order, for comparing two projections. Skips
   * bookkeeping that depends on how the state was reached.
   */
  dump(): Record<string, unknown[]> {
    const tables: Record<string, unknown[]> = {
      entries: this.all("SELECT * FROM entries ORDER BY id"),
      fts: this.all("SELECT entry_id, text FROM fts ORDER BY entry_id"),
      heads: this.all("SELECT * FROM heads ORDER BY target"),
      docs: this.all("SELECT * FROM docs ORDER BY key"),
      conflicts: this.all("SELECT * FROM conflicts ORDER BY entry_id"),
      flags: this.all("SELECT * FROM flags ORDER BY entry_id, reason"),
      writers: this.all("SELECT * FROM writers ORDER BY writer"),
      rebase_map: this.all("SELECT * FROM rebase_map ORDER BY entry_id"),
      scope_links: this.all("SELECT * FROM scope_links ORDER BY scope, name"),
    };
    for (const rule of this.rules.list()) {
      for (const name of rule.tables?.names ?? []) {
        tables[name] = this.all(`SELECT * FROM ${name} ORDER BY 1`);
      }
    }

    return tables;
  }

  /** Counters for `doctor`. */
  counters(): Record<string, number> {
    const count = (sql: string) => this.get<{ n: number }>(sql)?.n ?? 0;
    const counters: Record<string, number> = {
      entries: count("SELECT COUNT(*) AS n FROM entries"),
      writers: count("SELECT COUNT(*) AS n FROM writers"),
      conflictsOpen: count("SELECT COUNT(*) AS n FROM conflicts WHERE resolved_by IS NULL"),
      flagged: count("SELECT COUNT(DISTINCT entry_id) AS n FROM flags"),
      refolds: Number(this.getMeta("refolds") ?? "0"),
    };
    for (const row of this.all<{ reason: string; n: number }>(
      "SELECT reason, COUNT(*) AS n FROM flags GROUP BY reason ORDER BY reason",
    )) {
      counters[`flag:${row.reason}`] = row.n;
    }

    return counters;
  }

  // Query helpers, shared with queries.ts.

  all<T = Record<string, unknown>>(sql: string, ...params: SqlValue[]): T[] {
    return this.statement(sql).all(...params) as T[];
  }

  get<T = Record<string, unknown>>(sql: string, ...params: SqlValue[]): T | undefined {
    return this.statement(sql).get(...params) as T | undefined;
  }

  private run(sql: string, ...params: SqlValue[]): void {
    this.statement(sql).run(...params);
  }

  private statement(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (statement === undefined) {
      statement = this.database().prepare(sql);
      this.statements.set(sql, statement);
    }

    return statement;
  }

  private database(): DatabaseSync {
    this.open();

    return this.db as DatabaseSync;
  }

  private transaction<T>(body: () => T): T {
    const db = this.database();
    if (db.isTransaction) {
      return body();
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = body();
      db.exec("COMMIT");

      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  private schema(): string[] {
    return [...ENGINE_SCHEMA, ...this.rules.list().flatMap((rule) => rule.tables?.schema ?? [])];
  }

  private clear(): void {
    const names = [
      ...ENGINE_TABLES,
      ...this.rules.list().flatMap((rule) => rule.tables?.names ?? []),
    ];
    for (const name of names) {
      this.run(`DELETE FROM ${name}`);
    }
    this.run(
      "DELETE FROM meta WHERE key IN ('last_key', 'snapshot_id', 'snapshot_clock', " +
        "'snapshot_taken_at', 'snapshot_bloom', 'pending_refold_entries')",
    );
  }

  private getMeta(key: string): string | undefined {
    return this.get<{ value: string }>("SELECT value FROM meta WHERE key = ?", key)?.value;
  }

  private setMeta(key: string, value: string): void {
    this.run(
      "INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      key,
      value,
    );
  }

  private bump(key: string, by: number): void {
    this.setMeta(key, String(Number(this.getMeta(key) ?? "0") + by));
  }

  private recordProgress(progress: readonly SegmentProgress[]): void {
    for (const item of progress) {
      this.run(
        "INSERT INTO segments(writer, seq_start, next_offset, closed) VALUES (?, ?, ?, ?) " +
          "ON CONFLICT(writer, seq_start) DO UPDATE SET " +
          "next_offset = excluded.next_offset, closed = excluded.closed",
        item.writer,
        item.seqStart,
        item.nextOffset,
        item.closed ? 1 : 0,
      );
    }
  }

  /** True when a rebase record raises the clock of an entry that is already folded. */
  private rebaseMovesFolded(entry: Entry): boolean {
    const body = readRebaseBody(entry);
    if (body === null) {
      return false;
    }

    return Object.entries(body.mapping).some(([id, clock]) => {
      const known = this.clockOf(id);

      return known !== undefined && typeof clock === "number" && clock > known;
    });
  }

  private noteRebase(entry: Entry): void {
    if (!isRebaseEntry(entry)) {
      return;
    }
    const body = readRebaseBody(entry);
    for (const [id, clock] of Object.entries(body?.mapping ?? {})) {
      if (typeof clock === "number") {
        this.run(
          "INSERT INTO rebase_map(entry_id, clock) VALUES (?, ?) " +
            "ON CONFLICT(entry_id) DO UPDATE SET clock = MAX(clock, excluded.clock)",
          id,
          clock,
        );
      }
    }
  }

  private applyOne(entry: Entry, clock: number, frozen: boolean): void {
    const droppedBySnapshot = this.droppedMatcher();
    const missing = entry.parents.filter(
      (parent) => !this.has(parent) && !droppedBySnapshot(parent),
    );
    this.insertEntry(entry, clock, frozen);
    this.noteRebase(entry);
    if (missing.length > 0) {
      this.store.addFlag({
        entryId: entry.id,
        reason: "unknown-parent",
        detail: { parents: missing },
      });
    }
    applyEntry(this.store, this.rules, entry, clock);
  }

  private insertEntry(entry: Entry, clock: number, frozen: boolean): void {
    const identity = parseWriterId(entry.writer);
    const cause = entry.cause;
    this.run(
      "INSERT INTO arrivals(id) SELECT ? WHERE NOT EXISTS (SELECT 1 FROM arrivals WHERE id = ?)",
      entry.id, entry.id,
    );
    this.run(
      `INSERT INTO entries(
         id, writer, client, session, host, seq, clock, rebased_from, ts, action_ts, kind,
         target, scope, base, tier, private, idem_key, parents, cause, body,
         branch, pr, sha, ticket, worktree, frozen
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      entry.id,
      entry.writer,
      identity?.client ?? "",
      identity?.session ?? "",
      identity?.host ?? "",
      entry.seq,
      clock,
      clock === entry.clock ? null : entry.clock,
      entry.ts,
      cause.actionTs ?? entry.ts,
      entry.kind,
      entry.target,
      scopeOf(entry.target),
      entry.base,
      entry.tier,
      entry.private ? 1 : 0,
      entry.idemKey,
      JSON.stringify(entry.parents),
      JSON.stringify(cause),
      JSON.stringify(entry.body),
      cause.branch ?? null,
      cause.pr ?? null,
      cause.sha ?? null,
      cause.ticket ?? null,
      cause.worktree ?? null,
      frozen ? 1 : 0,
    );

    const text = searchableText(entry);
    if (text.length > 0) {
      this.run("INSERT INTO fts(entry_id, text) VALUES (?, ?)", entry.id, text);
    }

    this.run(
      `INSERT INTO writers(writer, client, session, host, last_seq, last_seen)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(writer) DO UPDATE SET
         last_seq = MAX(last_seq, excluded.last_seq),
         last_seen = MAX(last_seen, excluded.last_seen)`,
      entry.writer,
      identity?.client ?? "",
      identity?.session ?? "",
      identity?.host ?? "",
      entry.seq,
      entry.ts,
    );
  }

  /**
   * Whether the adopted snapshot folded an entry in and then dropped it. Read
   * from the index, since another process may have adopted a newer snapshot.
   */
  private droppedMatcher(): (id: string) => boolean {
    const snapshotId = this.snapshotId();
    if (this.dropped === null || this.dropped.snapshotId !== snapshotId) {
      const stored = this.getMeta("snapshot_bloom");
      this.dropped = {
        snapshotId,
        has: bloomMatcher(stored === undefined ? [] : (JSON.parse(stored) as BloomFilter[])),
      };
    }

    return this.dropped.has;
  }

  private loadSnapshot(snapshot: Snapshot): void {
    this.setMeta("snapshot_id", snapshot.id);
    this.setMeta("snapshot_clock", String(snapshot.clock));
    this.setMeta("snapshot_taken_at", snapshot.takenAt);
    this.setMeta("snapshot_bloom", JSON.stringify(snapshot.bloom ?? []));
    for (const [target, entryId, clock] of snapshot.state.heads) {
      this.store.setHead(target, { entryId, clock });
    }
    for (const [key, value] of snapshot.state.docs) {
      this.store.putDoc(key, value);
    }
    for (const conflict of snapshot.state.conflicts) {
      this.store.addConflict(conflict);
    }
    for (const flag of snapshot.state.flags) {
      this.store.addFlag(flag);
    }
    for (const retained of snapshot.entries) {
      this.insertEntry(retained.entry, retained.clock, true);
    }
  }

  private createFoldStore(): FoldStore {
    return {
      getHead: (target) => {
        const row = this.get<{ entry_id: string; clock: number }>(
          "SELECT entry_id, clock FROM heads WHERE target = ?",
          target,
        );

        return row === undefined ? undefined : { entryId: row.entry_id, clock: row.clock };
      },
      setHead: (target, head) => {
        this.run(
          "INSERT INTO heads(target, entry_id, clock) VALUES (?, ?, ?) " +
            "ON CONFLICT(target) DO UPDATE SET entry_id = excluded.entry_id, clock = excluded.clock",
          target,
          head.entryId,
          head.clock,
        );
      },
      getDoc: (key) => {
        const row = this.get<{ value: string }>("SELECT value FROM docs WHERE key = ?", key);

        return row === undefined ? undefined : (JSON.parse(row.value) as unknown);
      },
      putDoc: (key, value) => {
        this.run(
          "INSERT INTO docs(key, prefix, value) VALUES (?, ?, ?) " +
            "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
          key,
          prefixOf(key),
          JSON.stringify(value),
        );
        this.rules.for(key).tables?.onDoc(this.runner, key, value);
        this.changedDocs.add(key);
      },
      deleteDoc: (key) => {
        this.run("DELETE FROM docs WHERE key = ?", key);
        this.rules.for(key).tables?.onDoc(this.runner, key, undefined);
        this.changedDocs.add(key);
      },
      addConflict: (conflict) => {
        this.run(
          "INSERT OR REPLACE INTO conflicts(entry_id, target, expected_base, actual_head, resolved_by) " +
            "VALUES (?, ?, ?, ?, ?)",
          conflict.entryId,
          conflict.target,
          conflict.expectedBase,
          conflict.actualHead,
          conflict.resolvedBy,
        );
      },
      resolveConflicts: (target, entryId) => {
        this.run(
          "UPDATE conflicts SET resolved_by = ? WHERE target = ? AND resolved_by IS NULL",
          entryId,
          target,
        );
      },
      addFlag: (flag) => {
        this.run(
          "INSERT OR REPLACE INTO flags(entry_id, reason, detail) VALUES (?, ?, ?)",
          flag.entryId,
          flag.reason,
          flag.detail === undefined ? null : JSON.stringify(flag.detail),
        );
      },
    };
  }
}

type ConflictRow = {
  entry_id: string;
  target: string;
  expected_base: string | null;
  actual_head: string | null;
  resolved_by: string | null;
};

type FlagRow = {
  entry_id: string;
  reason: string;
  detail: string | null;
};

export function toConflict(row: ConflictRow): Conflict {
  return {
    entryId: row.entry_id,
    target: row.target,
    expectedBase: row.expected_base,
    actualHead: row.actual_head,
    resolvedBy: row.resolved_by,
  };
}

export function toFlag(row: FlagRow): Flag {
  return row.detail === null
    ? { entryId: row.entry_id, reason: row.reason }
    : { entryId: row.entry_id, reason: row.reason, detail: JSON.parse(row.detail) as unknown };
}

export function progressKey(writer: string, seqStart: number): string {
  return `${writer}\0${seqStart}`;
}

/** A target without its last segment: `docs/d1/notes` is in scope `docs/d1`. */
export function scopeOf(target: string): string {
  const slash = target.lastIndexOf("/");

  return slash === -1 ? target : target.slice(0, slash);
}

function dedupe(entries: readonly Entry[]): Entry[] {
  const byId = new Map<string, Entry>();
  for (const entry of entries) {
    if (!byId.has(entry.id)) {
      byId.set(entry.id, entry);
    }
  }

  return [...byId.values()];
}

/** Every string in the body, for full-text search. */
function searchableText(entry: Entry): string {
  const parts: string[] = [];
  let size = 0;
  const visit = (value: unknown): void => {
    if (size >= MAX_FTS_TEXT) {
      return;
    }
    if (typeof value === "string") {
      parts.push(value);
      size += value.length;
    } else if (Array.isArray(value)) {
      value.forEach(visit);
    } else if (typeof value === "object" && value !== null) {
      Object.values(value).forEach(visit);
    }
  };
  visit(entry.body);

  return parts.join("\n").slice(0, MAX_FTS_TEXT);
}

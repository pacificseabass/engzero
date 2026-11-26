import { randomUUID } from "node:crypto";

import { nextClock } from "./clock.js";
import {
  type Cause,
  type Entry,
  type EntryBody,
  type Tier,
  type WriterId,
  deriveEntryId,
} from "./entry.js";
import type { Conflict, Flag, Head, RuleRegistry, SqlValue } from "./fold/rules.js";
import { Log } from "./log.js";
import { Projection, type SegmentProgress, progressKey } from "./projection/projection.js";
import {
  type EntryPage,
  type EntryQuery,
  type ProjectedEntry,
  countEntries,
  getEntry,
  listConflicts,
  listDocs,
  listFlags,
  queryEntries,
} from "./projection/queries.js";
import type { WritableSegmentStore } from "./segments/segmentStore.js";
import type { Snapshot } from "./snapshot.js";
import { type WriterIdentity, captureCause, formatWriterId } from "./writer.js";

export type EngineOptions = {
  store: WritableSegmentStore;
  /** SQLite file for the projection, or ":memory:". */
  indexPath: string;
  rules: RuleRegistry;
  writer: WriterIdentity;
  now?: () => Date;
  /** Where this process is working. Defaults to cwd and git state. */
  captureCause?: () => Promise<Cause>;
};

export type EmitInput = {
  target: string;
  kind: string;
  body?: EntryBody;
  /** Head of the target the writer saw. Defaults to the current head. */
  base?: string | null;
  /** Other entries this one depends on. `base` is always included. */
  parents?: readonly string[];
  tier?: Tier;
  private?: boolean;
  /** Same key from the same writer is the same entry. Defaults to a random key. */
  idemKey?: string;
  /** Merged over the automatically captured cause. */
  cause?: Cause;
};

export type EmitResult = {
  entry: Entry;
  /** True when this writer had already written the entry and nothing was appended. */
  duplicate: boolean;
  /** What the rules noticed about the entry. Entries are flagged, never refused. */
  flags: Flag[];
  /** Set when the entry was applied over a head its writer had not seen. */
  conflict: Conflict | null;
};

/** What changed in the projection, for anything derived from it. */
export type EngineChange = {
  /**
   * `emit`: written by this engine. `sync`: read by this engine from segments
   * nobody had folded. `poll`: folded by another process on this machine,
   * which has already done whatever follows from it there.
   */
  source: "emit" | "sync" | "poll";
  /** Entries applied for the first time. */
  entries: Entry[];
  /** Document keys whose value changed. */
  docs: string[];
};

export type ChangeListener = (change: EngineChange) => void | Promise<void>;

export type SyncResult = {
  /** Entries read from segments that the projection did not have. */
  entries: number;
  /** True when they could not be applied in place and the projection was rebuilt. */
  refolded: boolean;
  /** Lines in segments that could not be read as entries. */
  damaged: number;
};

/**
 * The log, its projection, and one writer. Everything a consumer does goes
 * through here: `emit` to write, the read methods to query what was folded.
 *
 * Nothing touches the disk until the first call that needs it.
 */
export class Engine {
  readonly writer: WriterId;
  readonly host: string;
  private readonly store: WritableSegmentStore;
  private readonly log: Log;
  private readonly projection: Projection;
  private readonly now: () => Date;
  private readonly captureCause: () => Promise<Cause>;
  private readonly listeners = new Set<ChangeListener>();
  private ready: Promise<void> | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private notifying = 0;
  /** Highest index row `poll` has looked at. */
  private seenRow = 0;
  /** Entries above `seenRow` that listeners have already been told about. */
  private readonly announced = new Set<string>();

  constructor(options: EngineOptions) {
    this.writer = formatWriterId(options.writer);
    this.host = options.writer.host;
    this.store = options.store;
    this.log = new Log(options.store, this.writer);
    this.projection = new Projection({ path: options.indexPath, rules: options.rules });
    this.now = options.now ?? (() => new Date());
    this.captureCause = options.captureCause ?? (() => captureCause());
  }

  /**
   * Append an entry and fold it. The log never rejects: whatever the rules
   * think of the entry comes back as flags and a conflict, not as an error.
   *
   * Listeners run before this resolves. If one throws (a note cannot be
   * written, say), the error is rethrown, and the entry is already in the log.
   */
  emit(input: EmitInput): Promise<EmitResult> {
    return this.serialize(async () => {
      await this.prepare();

      const idemKey = input.idemKey ?? randomUUID();
      const id = deriveEntryId(this.writer, idemKey);
      const known = getEntry(this.projection, id);
      if (known !== null) {
        return this.result(known.entry, true);
      }

      if (this.projection.isDirty()) {
        // Another process left the projection needing a refold. Head and
        // frontier are only trustworthy after it.
        await this.refold();
      }
      const head = this.projection.head(input.target);
      const base = input.base === undefined ? (head?.entryId ?? null) : input.base;
      const parents = [...new Set([...(input.parents ?? []), ...(base === null ? [] : [base])])];
      const parentClocks = parents
        .map((parent) => this.projection.clockOf(parent))
        .filter((clock): clock is number => clock !== undefined);
      const cause = { ...(await this.captureCause()), ...input.cause };

      const { entry, duplicate } = await this.log.append({
        clock: nextClock(parentClocks, this.projection.frontier()),
        parents,
        ts: this.now().toISOString(),
        kind: input.kind,
        target: input.target,
        base,
        tier: input.tier ?? "durable",
        private: input.private ?? false,
        idemKey,
        cause,
        body: input.body ?? {},
      });
      if (duplicate) {
        // Written by another process of this session that the projection
        // has not caught up with yet.
        await this.catchUp();

        return this.result(entry, true);
      }

      const outcome = this.projection.apply([entry]);
      let docs = outcome.changedDocs;
      if (outcome.dirty) {
        // Another local process folded something at or above this clock in
        // the meantime. Rare, and a refold puts both in order.
        docs = await this.refold();
      }
      this.announced.add(entry.id);
      await this.notify({ source: "emit", entries: [entry], docs });

      return this.result(entry, false);
    });
  }

  /**
   * Read segments the projection has not seen, from other processes on this
   * machine or from other machines, and fold them in.
   */
  sync(): Promise<SyncResult> {
    return this.serialize(async () => {
      await this.prepare();

      return this.catchUp();
    });
  }

  /**
   * Tell listeners about entries another process on this machine has folded
   * since the last call. Returns how many there were.
   */
  poll(): Promise<number> {
    return this.serialize(async () => {
      await this.prepare();
      if (this.projection.isDirty()) {
        await this.catchUp();
      }
      const rows = this.projection.all<{ row: number; id: string }>(
        "SELECT rowid AS row, id FROM entries WHERE rowid > ? ORDER BY rowid",
        this.seenRow,
      );
      const entries: Entry[] = [];
      for (const row of rows) {
        this.seenRow = Math.max(this.seenRow, row.row);
        if (this.announced.delete(row.id)) {
          continue;
        }
        const found = getEntry(this.projection, row.id);
        if (found !== null) {
          entries.push(found.entry);
        }
      }
      await this.notify({ source: "poll", entries, docs: [] });

      return entries.length;
    });
  }

  /** Throw the projection away and fold the whole log again. */
  rebuild(): Promise<void> {
    return this.serialize(async () => {
      this.projection.open();
      this.ready = Promise.resolve();
      await this.refold();
    });
  }

  async head(target: string): Promise<Head | undefined> {
    await this.prepare();

    return this.projection.head(target);
  }

  /** Current folded state under a document key. */
  async doc<T = unknown>(key: string): Promise<T | undefined> {
    await this.prepare();

    return this.projection.doc<T>(key);
  }

  async docs<T = unknown>(prefix: string): Promise<Array<{ key: string; value: T }>> {
    await this.prepare();

    return listDocs<T>(this.projection, prefix);
  }

  async query(query: EntryQuery): Promise<EntryPage> {
    await this.prepare();

    return queryEntries(this.projection, query);
  }

  async entry(id: string): Promise<ProjectedEntry | null> {
    await this.prepare();

    return getEntry(this.projection, id);
  }

  async count(filter: { prefix?: string; scope?: string; target?: string } = {}): Promise<number> {
    await this.prepare();

    return countEntries(this.projection, filter);
  }

  async conflicts(filter: { prefix?: string; openOnly?: boolean } = {}): Promise<Conflict[]> {
    await this.prepare();

    return listConflicts(this.projection, filter);
  }

  async flags(filter: { entryId?: string; reason?: string } = {}): Promise<Flag[]> {
    await this.prepare();

    return listFlags(this.projection, filter);
  }

  /** Read rows from a table a rule set owns. */
  async select<T = Record<string, unknown>>(sql: string, ...params: SqlValue[]): Promise<T[]> {
    await this.prepare();

    return this.projection.all<T>(sql, ...params);
  }

  async counters(): Promise<Record<string, number>> {
    await this.prepare();

    return this.projection.counters();
  }

  /**
   * Be told when folded state changes. Returns a function that unsubscribes.
   * A listener may read from the engine. It must not emit.
   */
  onChange(listener: ChangeListener): () => void {
    this.listeners.add(listener);

    return () => {
      this.listeners.delete(listener);
    };
  }

  /** Close this writer's open segment and the index. */
  async close(): Promise<void> {
    await this.queue.catch(() => undefined);
    await this.store.close();
    this.projection.close();
    this.ready = null;
  }

  /** Open the index and catch up with the log, once per process. */
  private prepare(): Promise<void> {
    if (this.notifying > 0) {
      // A listener is reading what it was just told about. The projection is
      // open and consistent at this point, and waiting for the catch-up that
      // is notifying it would wait on itself.
      return Promise.resolve();
    }
    if (this.ready === null) {
      this.ready = (async () => {
        this.projection.open();
        await this.catchUp();
        this.markSeen();
      })();
      this.ready.catch(() => {
        this.ready = null;
      });
    }

    return this.ready;
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);

    return run;
  }

  private async catchUp(): Promise<SyncResult> {
    if (this.projection.isDirty()) {
      const docs = await this.refold();
      await this.notify({ source: "sync", entries: [], docs });

      return { entries: 0, refolded: true, damaged: 0 };
    }

    const stamps = this.projection.writerStamps();
    const progress = this.projection.segmentProgress();
    const stillOpen = new Set(
      [...progress.values()].filter((item) => !item.closed).map((item) => item.writer),
    );
    const seenStamps = new Map<string, string>();
    const updates: SegmentProgress[] = [];
    const fresh: Entry[] = [];
    let damaged = 0;

    for (const writer of await this.store.listWriters()) {
      const stamp = await this.store.stamp(writer);
      // An unchanged stamp means no segment was created, closed or removed.
      // A segment that was open may still have grown.
      if (stamps.get(writer) === stamp && !stillOpen.has(writer)) {
        continue;
      }
      for (const ref of await this.store.listSegments(writer)) {
        const known = progress.get(progressKey(writer, ref.seqStart));
        if (known?.closed === true) {
          continue;
        }
        const read = await this.store.read(ref, known?.nextOffset ?? 0);
        damaged += read.damaged;
        fresh.push(...read.entries);
        updates.push({
          writer,
          seqStart: ref.seqStart,
          nextOffset: read.nextOffset,
          closed: !ref.open,
        });
      }
      seenStamps.set(writer, stamp);
    }

    if (fresh.length === 0 && updates.length === 0 && seenStamps.size === 0) {
      return { entries: 0, refolded: false, damaged };
    }

    const unseen = fresh.filter((entry) => !this.projection.has(entry.id));
    const outcome = this.projection.apply(fresh, updates);
    this.projection.setWriterStamps(seenStamps);

    let docs = outcome.changedDocs;
    if (outcome.dirty) {
      docs = await this.refold();
    }
    if (unseen.length > 0) {
      // Announced here, so a later poll must not announce them again.
      for (const entry of unseen) {
        this.announced.add(entry.id);
      }
      await this.notify({ source: "sync", entries: unseen, docs });
    }

    return { entries: unseen.length, refolded: outcome.dirty, damaged };
  }

  /**
   * Rebuild the projection from the adopted snapshot and every entry it does
   * not cover. Returns the keys of the documents that ended up different.
   */
  private async refold(): Promise<string[]> {
    const before = new Map(
      this.projection
        .all<{ key: string; value: string }>("SELECT key, value FROM docs")
        .map((row) => [row.key, row.value]),
    );

    const snapshot = await this.adoptedSnapshot();
    const entries: Entry[] = [];
    const updates: SegmentProgress[] = [];
    const stamps = new Map<string, string>();

    for (const writer of await this.store.listWriters()) {
      stamps.set(writer, await this.store.stamp(writer));
      const covered = snapshot?.hwm[writer] ?? 0;
      for (const ref of await this.store.listSegments(writer, covered + 1)) {
        const read = await this.store.read(ref);
        entries.push(...read.entries);
        updates.push({
          writer,
          seqStart: ref.seqStart,
          nextOffset: read.nextOffset,
          closed: !ref.open,
        });
      }
    }

    this.projection.rebuild(entries, snapshot, updates);
    this.projection.setWriterStamps(stamps);
    // A rebuild renumbers the index rows.
    this.markSeen();

    const changed: string[] = [];
    const after = this.projection.all<{ key: string; value: string }>(
      "SELECT key, value FROM docs",
    );
    for (const row of after) {
      if (before.get(row.key) !== row.value) {
        changed.push(row.key);
      }
      before.delete(row.key);
    }

    return [...changed, ...before.keys()];
  }

  /** Everything folded so far has been announced, or needs no announcing. */
  private markSeen(): void {
    this.seenRow =
      this.projection.get<{ row: number | null }>("SELECT MAX(rowid) AS row FROM entries")?.row ?? 0;
    this.announced.clear();
  }

  /** The snapshot to fold from. Snapshots are wired in with compaction. */
  private async adoptedSnapshot(): Promise<Snapshot | null> {
    return null;
  }

  private result(entry: Entry, duplicate: boolean): EmitResult {
    const [conflict] = listConflicts(this.projection, { entryId: entry.id });

    return {
      entry,
      duplicate,
      flags: listFlags(this.projection, { entryId: entry.id }),
      conflict: conflict ?? null,
    };
  }

  private async notify(change: EngineChange): Promise<void> {
    if (change.entries.length === 0 && change.docs.length === 0) {
      return;
    }
    let failure: unknown;
    this.notifying += 1;
    try {
      for (const listener of this.listeners) {
        try {
          await listener(change);
        } catch (error) {
          failure ??= error;
        }
      }
    } finally {
      this.notifying -= 1;
    }
    if (failure !== undefined) {
      throw failure;
    }
  }
}

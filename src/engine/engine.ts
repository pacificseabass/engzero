import { AsyncLocalStorage } from "node:async_hooks";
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
import { type OrderedEntry, REBASE_KIND, REBASE_TARGET } from "./fold/fold.js";
import type { Conflict, Flag, Head, RuleRegistry, SqlValue } from "./fold/rules.js";
import { Log } from "./log.js";
import { isPrunable } from "./prune.js";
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
import { planRebase } from "./rebase.js";
import type { SegmentRef, WritableSegmentStore } from "./segments/segmentStore.js";
import {
  type Snapshot,
  type SnapshotRef,
  archiveEntries,
  chooseSnapshot,
  chooseSnapshotRef,
  dominates,
  isSubsumed,
  snapshotRef,
} from "./snapshot.js";
import { takeSnapshot } from "./takeSnapshot.js";
import {
  type WriterIdentity,
  captureCause,
  formatWriterId,
  systemWriter,
} from "./writer.js";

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
  /** Entries of this machine that were given clocks above a newly adopted snapshot. */
  rebased: number;
};

export type CompactOptions = {
  /** How old a covered entry must be before its raw log line is deleted. */
  retentionMs?: number;
  /** Take the snapshot but delete nothing. */
  keepSegments?: boolean;
};

export type CompactResult = {
  /** The snapshot taken, or null when there was nothing new to cover. */
  snapshot: { id: string; clock: number; covered: number; retained: number } | null;
  /** Segments deleted because the snapshot covers them and they aged out. */
  prunedSegments: number;
  /** Older snapshots deleted because the adopted one covers everything they did. */
  removedSnapshots: number;
};

/** Where this machine stands relative to the log directory. */
export type SyncStatus = {
  writers: Array<{
    writer: string;
    /** Highest seq found in the writer's segments. */
    seen: number;
    /** Highest seq folded into the index. */
    applied: number;
  }>;
  snapshot: { id: string; clock: number; takenAt: string } | null;
  /** Other snapshots present that the adopted one does not cover. */
  otherSnapshots: number;
  conflictsOpen: number;
};

export const DEFAULT_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_REBASE_ROUNDS = 5;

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
  /** The machine's own writer, for records the engine writes on its own behalf. */
  private readonly systemLog: Log;
  private readonly rules: RuleRegistry;
  private readonly projection: Projection;
  private readonly snapshotCache = new Map<string, Snapshot>();
  private readonly now: () => Date;
  private readonly captureCause: () => Promise<Cause>;
  private readonly listeners = new Set<ChangeListener>();
  private ready: Promise<void> | null = null;
  private openingSync: SyncResult | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly notification = new AsyncLocalStorage<{ active: boolean }>();
  /** Highest local arrival position examined by `poll`. */
  private seenPosition = 0;
  /** Entries above `seenPosition` that listeners have already been told about. */
  private readonly announced = new Set<string>();

  constructor(options: EngineOptions) {
    this.writer = formatWriterId(options.writer);
    this.host = options.writer.host;
    this.store = options.store;
    this.log = new Log(options.store, this.writer);
    this.systemLog = new Log(options.store, formatWriterId(systemWriter(this.host)));
    this.rules = options.rules;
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
      // Opening catches up already. Report that, instead of the nothing a
      // second pass straight after it would find.
      const opening = this.ready === null;
      await this.prepare();

      return opening && this.openingSync !== null ? this.openingSync : this.catchUp();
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
      const rows = this.projection.all<{ position: number; id: string }>(
        "SELECT position, id FROM arrivals WHERE position > ? ORDER BY position",
        this.seenPosition,
      );
      const entries: Entry[] = [];
      for (const row of rows) {
        this.seenPosition = row.position;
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

  /**
   * Fold everything that can be frozen into a snapshot, then delete the raw
   * segments it covers once they are older than the retention window.
   *
   * Durable entries stay in the snapshot, so history survives. A machine
   * never deletes an entry no snapshot has covered.
   */
  compact(options: CompactOptions = {}): Promise<CompactResult> {
    return this.serialize(async () => {
      await this.prepare();
      await this.catchUp();

      const now = this.now();
      const { all, winner } = await this.loadSnapshots();
      const pending = await this.readPending(winner);
      const taken = takeSnapshot({
        winner,
        entries: [...pending.entries, ...archiveEntries(all, winner)],
        rules: this.rules,
        takenBy: this.systemLog.writer,
        takenAt: now.toISOString(),
      });

      const adopted = taken ?? winner;
      if (adopted !== null && (taken !== null || options.keepSegments !== true)) {
        await this.store.writeSnapshot(adopted);
        this.snapshotCache.set(adopted.id, adopted);
      }

      let removedSnapshots = 0;
      let prunedSegments = 0;
      if (adopted !== null && options.keepSegments !== true) {
        for (const snapshot of all) {
          // Everything it covered is in the adopted one, entries included.
          if (snapshot.id !== adopted.id && dominates(adopted, snapshot)) {
            await this.store.removeSnapshot(snapshotRef(snapshot));
            this.snapshotCache.delete(snapshot.id);
            removedSnapshots += 1;
          }
        }
        prunedSegments = await this.prune(
          adopted,
          now.getTime(),
          options.retentionMs ?? DEFAULT_RETENTION_MS,
        );
      }
      if (taken !== null) {
        const docs = await this.refold();
        await this.notify({ source: "sync", entries: [], docs });
      }

      return {
        snapshot:
          taken === null
            ? null
            : {
                id: taken.id,
                clock: taken.clock,
                covered: Object.values(taken.hwm).reduce((total, seq) => total + seq, 0),
                retained: taken.entries.length,
              },
        prunedSegments,
        removedSnapshots,
      };
    });
  }

  /**
   * Whether a snapshot is due: there is something to cover, and it has been
   * `cadenceMs` since the last snapshot, or since the log began if there is
   * none yet.
   */
  async compactionDue(cadenceMs: number): Promise<boolean> {
    await this.prepare();
    const oldest = this.projection.get<{ ts: string | null }>(
      "SELECT MIN(ts) AS ts FROM entries WHERE frozen = 0",
    )?.ts;
    if (oldest === undefined || oldest === null) {
      return false;
    }
    const since = this.projection.snapshotInfo()?.takenAt || oldest;

    return this.now().getTime() - Date.parse(since) >= cadenceMs;
  }

  /** How far the index is behind the log directory, and which snapshot it folds from. */
  async status(): Promise<SyncStatus> {
    await this.prepare();
    const applied = new Map(
      this.projection
        .all<{ writer: string; last_seq: number }>("SELECT writer, last_seq FROM writers")
        .map((row) => [row.writer, row.last_seq]),
    );
    const refs = await this.store.listSnapshots();
    const winner = chooseSnapshotRef(refs, this.rules.version);
    const hwm = winner === null ? {} : ((await this.snapshot(winner))?.hwm ?? {});
    const writers: SyncStatus["writers"] = [];

    for (const writer of await this.store.listWriters()) {
      let seen = hwm[writer] ?? 0;
      const segments = await this.store.listSegments(writer);
      const last = segments[segments.length - 1];
      if (last !== undefined) {
        const { entries } = await this.store.read(last);
        seen = Math.max(seen, entries[entries.length - 1]?.seq ?? last.seqStart - 1);
      }
      writers.push({ writer, seen, applied: Math.max(applied.get(writer) ?? 0, hwm[writer] ?? 0) });
    }

    return {
      writers,
      snapshot: this.projection.snapshotInfo(),
      otherSnapshots: refs.filter((ref) => ref.id !== winner?.id).length,
      conflictsOpen: (await this.counters()).conflictsOpen ?? 0,
    };
  }

  /** Throw the projection away and fold the whole log again. */
  rebuild(): Promise<void> {
    return this.serialize(async () => {
      const opening = this.ready === null;
      if (!opening) {
        await this.ready;
      }
      this.projection.open();
      this.ready = this.refold().then(() => {
        if (opening) {
          this.markSeen();
        }
      });
      try {
        await this.ready;
      } catch (error) {
        this.ready = null;
        throw error;
      }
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

  /**
   * Close segments left open by processes on this machine that are gone, so
   * their last entries become visible to other machines.
   */
  async tidy(idleMs: number): Promise<number> {
    return (await this.store.closeIdleSegments?.(idleMs)) ?? 0;
  }

  /** Whether this engine has opened anything. Closing an unused one should stay free. */
  wasUsed(): boolean {
    return this.ready !== null;
  }

  /** Close this writer's open segment and the index. */
  async close(): Promise<void> {
    if (this.notification.getStore()?.active) {
      throw new Error("A change listener cannot close this engine.");
    }
    await this.queue.catch(() => undefined);
    try {
      await this.store.close();
    } finally {
      this.ready = null;
      this.projection.close();
    }
  }

  /** Open the index and catch up with the log, once per process. */
  private prepare(): Promise<void> {
    if (this.notification.getStore()?.active) {
      // A listener is reading what it was just told about. The projection is
      // open and consistent at this point, and waiting for the catch-up that
      // is notifying it would wait on itself.
      return Promise.resolve();
    }
    if (this.ready === null) {
      this.ready = (async () => {
        this.projection.open();
        this.openingSync = await this.catchUp();
        this.markSeen();
      })();
      this.ready.catch(() => {
        this.ready = null;
      });
    }

    return this.ready;
  }

  private serialize<T>(task: () => Promise<T>): Promise<T> {
    if (this.notification.getStore()?.active) {
      return Promise.reject(new Error("A change listener may only read from this engine."));
    }
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);

    return run;
  }

  private async catchUp(): Promise<SyncResult> {
    const version = this.projection.dataVersion();
    const refs = await this.store.listSnapshots();
    const winnerRef = chooseSnapshotRef(refs, this.rules.version);
    const archiveKey = refs
      .filter((ref) => ref.id !== winnerRef?.id)
      .map((ref) => ref.id)
      .sort()
      .join(",");

    // A snapshot arrived, or the one this index was built on is gone. The
    // common case reads no snapshot file at all: the names say enough.
    const snapshotChanged = (winnerRef?.id ?? null) !== this.projection.snapshotId();
    if (this.projection.isDirty() || snapshotChanged) {
      const docs = await this.refold();
      const rebased = await this.rebaseStragglers();
      await this.notify({ source: "sync", entries: [], docs });

      return { entries: 0, refolded: true, damaged: 0, rebased };
    }

    const winner = winnerRef === null ? null : await this.snapshot(winnerRef);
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
        // A closed segment read to its end never changes. One that has grown
        // since was only partly delivered when it was first read.
        if (known?.closed === true && (ref.size === undefined || ref.size <= known.nextOffset)) {
          continue;
        }
        const read = await this.store.read(ref, known?.nextOffset ?? 0);
        damaged += read.damaged;
        for (const entry of read.entries) {
          fresh.push(entry);
        }
        updates.push({
          writer,
          seqStart: ref.seqStart,
          nextOffset: read.nextOffset,
          // A file that stops mid-line is still arriving, whatever its name
          // says. Keeping it open here means it is looked at again.
          closed: !ref.open && read.partial !== true,
        });
      }
      seenStamps.set(writer, stamp);
    }

    // Snapshots this machine did not adopt still hold entries it may lack.
    const archivesChanged = archiveKey !== (this.projection.note("archives") ?? "");
    let loadedArchiveKey = archiveKey;
    if (archivesChanged) {
      const { all } = await this.loadSnapshots();
      for (const entry of archiveEntries(all, winner)) {
        fresh.push(entry);
      }
      loadedArchiveKey = all.filter((s) => s.id !== winner?.id).map((s) => s.id).sort().join(",");
    }

    if (fresh.length === 0 && updates.length === 0 && seenStamps.size === 0 && !archivesChanged) {
      return { entries: 0, refolded: false, damaged, rebased: 0 };
    }

    // What the snapshot covers is already in its state. Raw copies of those
    // entries may still be on disk until they are pruned.
    const uncovered = winner === null ? fresh : fresh.filter((entry) => !isSubsumed(winner, entry));
    const unseen = uncovered.filter((entry) => !this.projection.has(entry.id));
    const outcome = this.projection.ifUnchanged(version, () => {
      const applied = this.projection.apply(uncovered, updates);
      this.projection.setWriterStamps(seenStamps);
      this.projection.setNote("archives", loadedArchiveKey);
      return applied;
    });
    if (outcome === undefined) {
      return this.catchUp();
    }

    let docs = outcome.changedDocs;
    if (outcome.dirty) {
      docs = await this.refold();
    }
    const rebased = await this.rebaseStragglers();
    if (unseen.length > 0) {
      // Announced here, so a later poll must not announce them again.
      for (const entry of unseen) {
        this.announced.add(entry.id);
      }
      await this.notify({ source: "sync", entries: unseen, docs });
    }

    return { entries: unseen.length, refolded: outcome.dirty, damaged, rebased };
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

    for (;;) {
      const version = this.projection.dataVersion();
      const { all, winner } = await this.loadSnapshots();
      const pending = await this.readPending(winner);
      const published = this.projection.ifUnchanged(version, () => {
        this.projection.rebuild(
          [...pending.entries, ...archiveEntries(all, winner)],
          winner,
          pending.progress,
        );
        this.projection.setWriterStamps(pending.stamps);
        this.projection.setNote(
          "archives",
          all
            .filter((snapshot) => snapshot !== winner)
            .map((snapshot) => snapshot.id)
            .sort()
            .join(","),
        );
        return true;
      });
      if (published) {
        break;
      }
    }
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

  /** Every raw entry the snapshot does not cover, with how far each segment was read. */
  private async readPending(winner: Snapshot | null): Promise<{
    entries: Entry[];
    progress: SegmentProgress[];
    stamps: Map<string, string>;
  }> {
    const entries: Entry[] = [];
    const progress: SegmentProgress[] = [];
    const stamps = new Map<string, string>();

    for (const writer of await this.store.listWriters()) {
      stamps.set(writer, await this.store.stamp(writer));
      const covered = winner?.hwm[writer] ?? 0;
      const refs = await this.store.listSegments(writer);
      for (const [index, ref] of refs.entries()) {
        const next = refs[index + 1];
        const closed = !ref.open;
        if (closed && next !== undefined && next.seqStart - 1 <= covered) {
          // Wholly covered by the snapshot. Remember it as read, unread.
          progress.push({ writer, seqStart: ref.seqStart, nextOffset: 0, closed: true });
          continue;
        }
        const read = await this.store.read(ref);
        for (const entry of read.entries) {
          if (entry.seq > covered) {
            entries.push(entry);
          }
        }
        progress.push({
          writer,
          seqStart: ref.seqStart,
          nextOffset: read.nextOffset,
          closed: closed && read.partial !== true,
        });
      }
    }

    return { entries, progress, stamps };
  }

  /**
   * Give this machine's own stragglers clocks above the adopted snapshot.
   *
   * An entry the snapshot does not cover, but that orders at or below its
   * clock, is applied after the snapshot here while a fold of the whole log
   * would place it among entries the snapshot has frozen. A rebase record
   * moves it above the snapshot so both agree. Only the machine that wrote an
   * entry rebases it, which keeps it to one record per straggler per snapshot.
   */
  private async rebaseStragglers(): Promise<number> {
    let rebased = 0;
    for (let round = 0; round < MAX_REBASE_ROUNDS; round += 1) {
      const info = this.projection.snapshotInfo();
      if (info === null) {
        return rebased;
      }
      const rows = this.projection.all<{ id: string }>(
        "SELECT id FROM entries WHERE frozen = 0 AND clock <= ? AND host = ? " +
          "ORDER BY clock, writer, seq",
        info.clock,
        this.host,
      );
      const stragglers: OrderedEntry[] = [];
      for (const row of rows) {
        const found = getEntry(this.projection, row.id);
        if (found !== null) {
          stragglers.push({ entry: found.entry, clock: found.orderedClock });
        }
      }
      if (stragglers.length === 0) {
        return rebased;
      }

      const plan = planRebase({ id: info.id, clock: info.clock }, stragglers);
      await this.systemLog.append({
        clock: nextClock([plan.maxClock], this.projection.frontier()),
        parents: [],
        ts: this.now().toISOString(),
        kind: REBASE_KIND,
        target: REBASE_TARGET,
        base: null,
        tier: "durable",
        private: false,
        idemKey: plan.idemKey,
        cause: {},
        body: plan.body,
      });
      // The record moves entries that are already folded, so fold again. If
      // the record was already in the log (written, then the process died
      // before folding it), this is what finally applies it.
      await this.refold();
      rebased += stragglers.length;
    }

    return rebased;
  }

  /** Delete closed segments the snapshot covers entirely and that have aged out. */
  private async prune(snapshot: Snapshot, nowMs: number, retentionMs: number): Promise<number> {
    let pruned = 0;
    for (const writer of await this.store.listWriters()) {
      const refs: SegmentRef[] = await this.store.listSegments(writer);
      // The newest segment stays, open or closed: the writer's next seq is
      // recovered from it.
      let anchor = refs.length - 1;
      while (anchor > 0) {
        const last = refs[anchor];
        const { entries } = await this.store.read(last);
        if (entries.some((entry) => entry.writer === writer && entry.seq >= last.seqStart)) {
          break;
        }
        // A crash can leave an empty open segment. Recovery may discard
        // it, so keep the previous segment that actually records a seq.
        anchor--;
      }
      for (let index = 0; index < anchor; index++) {
        const ref = refs[index];
        if (ref.open) {
          continue;
        }
        const nextStart = refs[index + 1].seqStart;
        if (nextStart - 1 > (snapshot.hwm[writer] ?? 0)) {
          break;
        }
        // A partial sync can stop exactly at a newline. Only the next
        // filename proves that the entire sequence range has arrived.
        const { entries, damaged, partial } = await this.store.read(ref);
        if (
          !partial && damaged === 0 && entries.length === nextStart - ref.seqStart &&
          entries.every((entry, offset) =>
            entry.writer === writer && entry.seq === ref.seqStart + offset &&
            isPrunable(entry, snapshot, nowMs, retentionMs))
        ) {
          await this.store.remove(ref);
          pruned += 1;
        }
      }
    }

    return pruned;
  }

  /** Every snapshot in the store, and the one to fold from. */
  private async loadSnapshots(): Promise<{ all: Snapshot[]; winner: Snapshot | null }> {
    const refs = await this.store.listSnapshots();
    const present = new Set(refs.map((ref) => ref.id));
    for (const id of [...this.snapshotCache.keys()]) {
      if (!present.has(id)) {
        this.snapshotCache.delete(id);
      }
    }
    const all: Snapshot[] = [];
    for (const ref of refs) {
      const snapshot = await this.snapshot(ref);
      if (snapshot !== null) {
        all.push(snapshot);
      }
    }
    return { all, winner: chooseSnapshot(all, this.rules.version) };
  }

  /** Read one snapshot, once per process. Null if it vanished or cannot be read. */
  private async snapshot(ref: SnapshotRef): Promise<Snapshot | null> {
    const cached = this.snapshotCache.get(ref.id);
    if (cached !== undefined) {
      return cached;
    }
    try {
      const snapshot = await this.store.readSnapshot(ref);
      this.snapshotCache.set(ref.id, snapshot);

      return snapshot;
    } catch {
      // Being synced, or deleted by another machine's compaction. The next
      // catch-up looks again.
      return null;
    }
  }

  /** Everything folded so far has been announced, or needs no announcing. */
  private markSeen(): void {
    this.seenPosition =
      this.projection.get<{ last: number | null }>("SELECT MAX(position) AS last FROM arrivals")?.last ?? 0;
    this.announced.clear();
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
    const context = { active: true };
    try {
      for (const listener of this.listeners) {
        try {
          await this.notification.run(context, listener, change);
        } catch (error) {
          failure ??= error;
        }
      }
    } finally {
      context.active = false;
    }
    if (failure !== undefined) {
      throw failure;
    }
  }
}

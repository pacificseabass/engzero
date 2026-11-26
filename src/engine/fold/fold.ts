import { compareOrder } from "../clock.js";
import type { Entry } from "../entry.js";
import { type Snapshot, isSubsumed, subsumedIds } from "../snapshot.js";
import {
  type FoldStore,
  MemoryFoldStore,
  type RuleRegistry,
  applyEntry,
} from "./rules.js";

export const REBASE_TARGET = "sys/rebase";
export const REBASE_KIND = "rebase";

/** Body of a `sys/rebase` entry: new clocks for entries a snapshot missed. */
export type RebaseBody = {
  snapshotId: string;
  mapping: Record<string, number>;
};

/** An entry with the clock it is ordered at, which rebase may have raised. */
export type OrderedEntry = {
  entry: Entry;
  clock: number;
};

export function isRebaseEntry(entry: Entry): boolean {
  return entry.target === REBASE_TARGET && entry.kind === REBASE_KIND;
}

export function readRebaseBody(entry: Entry): RebaseBody | null {
  const { snapshotId, mapping } = entry.body as Partial<RebaseBody>;
  if (typeof snapshotId !== "string" || typeof mapping !== "object" || mapping === null) {
    return null;
  }

  return { snapshotId, mapping };
}

/** An entry outside the pending set that is already folded. */
export type KnownEntry = {
  /** The clock it is ordered at. */
  clock: number;
  /** The clock it was written with. */
  written: number;
};

/**
 * What is already folded, for ordering new entries against it. A fold from a
 * snapshot or from empty has nothing to look up and omits this.
 */
export type KnownEntries = {
  byId(id: string): KnownEntry | undefined;
  byWriterSeq(writer: string, seq: number): KnownEntry | undefined;
  /** A rebase clock recorded for an entry before the entry itself arrived. */
  rebased(id: string): number | undefined;
};

/**
 * Give every pending entry the clock it is ordered at, and sort.
 *
 * Three things can raise an entry above the clock it was written with: a
 * rebase record, a parent that now orders later, and the same writer's
 * previous entry ordering later. The last two keep cause before effect, and a
 * writer's own entries in the order it wrote them, whatever rebase did to
 * their ancestors.
 *
 * Every pending rebase record counts, whichever snapshot it was written
 * against. Records only ever raise clocks, every machine holds the same
 * pending records once synced, and an entry a snapshot has covered keeps the
 * clock that snapshot froze, so the result is the same everywhere.
 */
export function orderEntries(
  pending: readonly Entry[],
  known?: KnownEntries,
): OrderedEntry[] {
  const mapped = new Map<string, number>();
  for (const entry of pending) {
    if (!isRebaseEntry(entry)) {
      continue;
    }
    const body = readRebaseBody(entry);
    if (body === null) {
      continue;
    }
    for (const [id, clock] of Object.entries(body.mapping)) {
      if (typeof clock === "number" && clock > (mapped.get(id) ?? 0)) {
        mapped.set(id, clock);
      }
    }
  }

  const byId = new Map<string, Entry>();
  const byWriterSeq = new Map<string, Entry>();
  for (const entry of pending) {
    byId.set(entry.id, entry);
    byWriterSeq.set(writerSeqKey(entry.writer, entry.seq), entry);
  }

  // A parent always has a lower written clock than its child, so one pass in
  // written-clock order sees every parent before the entries that depend on it.
  const byWrittenClock = [...pending].sort((a, b) => compareOrder(a, b));
  const effective = new Map<string, number>();

  for (const entry of byWrittenClock) {
    let clock = Math.max(
      entry.clock,
      mapped.get(entry.id) ?? 0,
      known?.rebased(entry.id) ?? 0,
    );

    for (const parentId of entry.parents) {
      const parent = byId.get(parentId);
      if (parent !== undefined) {
        const parentClock = effective.get(parent.id);
        // A parent that is not older than its child is malformed; ignore it
        // for ordering instead of letting it drag the child around.
        if (parentClock !== undefined && parent.clock < entry.clock) {
          clock = Math.max(clock, parentClock + 1);
        }
        continue;
      }
      const folded = known?.byId(parentId);
      if (folded !== undefined && folded.written < entry.clock) {
        clock = Math.max(clock, folded.clock + 1);
      }
    }

    const previous = byWriterSeq.get(writerSeqKey(entry.writer, entry.seq - 1));
    if (previous !== undefined) {
      const previousClock = effective.get(previous.id);
      if (previousClock !== undefined) {
        clock = Math.max(clock, previousClock + 1);
      }
    } else {
      const folded = known?.byWriterSeq(entry.writer, entry.seq - 1);
      if (folded !== undefined && folded.written <= entry.clock) {
        clock = Math.max(clock, folded.clock + 1);
      }
    }

    effective.set(entry.id, clock);
  }

  return pending
    .map((entry) => ({ entry, clock: effective.get(entry.id) ?? entry.clock }))
    .sort((a, b) =>
      compareOrder(
        { clock: a.clock, writer: a.entry.writer, seq: a.entry.seq },
        { clock: b.clock, writer: b.entry.writer, seq: b.entry.seq },
      ),
    );
}

/**
 * Apply already ordered entries to a store. An entry whose parent has not been
 * applied before it (not synced yet, or ordered later) is flagged.
 */
export function applyOrdered(
  store: FoldStore,
  rules: RuleRegistry,
  ordered: readonly OrderedEntry[],
  alreadyApplied: (entryId: string) => boolean,
): void {
  const applied = new Set<string>();

  for (const { entry, clock } of ordered) {
    const missing = entry.parents.filter(
      (parent) => !applied.has(parent) && !alreadyApplied(parent),
    );
    if (missing.length > 0) {
      store.addFlag({
        entryId: entry.id,
        reason: "unknown-parent",
        detail: { parents: missing },
      });
    }

    applyEntry(store, rules, entry, clock);
    applied.add(entry.id);
  }
}

export type FoldResult = {
  store: MemoryFoldStore;
  /** Entries applied on top of the snapshot, in order. */
  ordered: OrderedEntry[];
  /** Highest clock folded so far, including the snapshot's. */
  frontier: number;
};

/**
 * Pure fold: start from the snapshot (or empty), skip what it already covers,
 * order the rest, and apply.
 */
export function fold(
  entries: Iterable<Entry>,
  snapshot: Snapshot | null,
  rules: RuleRegistry,
): FoldResult {
  const pending = pendingEntries(entries, snapshot);
  const ordered = orderEntries(pending);
  const store =
    snapshot === null ? new MemoryFoldStore() : MemoryFoldStore.from(snapshot.state);
  const covered = snapshot === null ? new Set<string>() : subsumedIds(snapshot);

  applyOrdered(store, rules, ordered, (id) => covered.has(id));

  return {
    store,
    ordered,
    frontier: Math.max(snapshot?.clock ?? 0, ordered[ordered.length - 1]?.clock ?? 0),
  };
}

/** Entries the snapshot has not folded in, one per id. */
export function pendingEntries(
  entries: Iterable<Entry>,
  snapshot: Snapshot | null,
): Entry[] {
  const pending = new Map<string, Entry>();
  for (const entry of entries) {
    if (snapshot !== null && isSubsumed(snapshot, entry)) {
      continue;
    }
    if (!pending.has(entry.id)) {
      pending.set(entry.id, entry);
    }
  }

  return [...pending.values()];
}

function writerSeqKey(writer: string, seq: number): string {
  return `${writer}\0${seq}`;
}

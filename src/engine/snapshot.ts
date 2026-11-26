import type { Entry, WriterId } from "./entry.js";
import type { FoldDump } from "./fold/rules.js";

/** A durable entry a snapshot keeps, with the clock it was folded at. */
export type RetainedEntry = {
  /** The entry exactly as written. */
  entry: Entry;
  /** The clock it was ordered at when the snapshot folded it. Frozen from then on. */
  clock: number;
};

/**
 * Fold state at a point in the log, plus what is needed to carry on from it
 * after the entries behind it are pruned.
 */
export type Snapshot = {
  id: string;
  /** Highest clock folded in. Everything not covered must order above it. */
  clock: number;
  takenAt: string;
  takenBy: WriterId;
  rulesVersion: string;
  /** The snapshot this one was built on. */
  prev: string | null;
  /** Per writer, the highest seq folded in. Every seq up to it is covered. */
  hwm: Record<WriterId, number>;
  state: FoldDump;
  /**
   * Every durable entry covered so far. This is the history that survives
   * pruning, and it is what lets a machine fold in entries from a snapshot it
   * did not adopt.
   */
  entries: RetainedEntry[];
};

export function isSubsumed(snapshot: Snapshot, entry: Pick<Entry, "writer" | "seq">): boolean {
  return entry.seq <= (snapshot.hwm[entry.writer] ?? 0);
}

const subsumedIdCache = new WeakMap<Snapshot, Set<string>>();

/** Ids of the entries a snapshot retains. */
export function subsumedIds(snapshot: Snapshot): Set<string> {
  let ids = subsumedIdCache.get(snapshot);
  if (ids === undefined) {
    ids = new Set(snapshot.entries.map((retained) => retained.entry.id));
    subsumedIdCache.set(snapshot, ids);
  }

  return ids;
}

/** How many entries a snapshot covers. Seqs are contiguous, so the sum counts them. */
export function snapshotWeight(snapshot: Snapshot): number {
  let weight = 0;
  for (const seq of Object.values(snapshot.hwm)) {
    weight += seq;
  }

  return weight;
}

/**
 * Total order over snapshots that depends only on their content, so every
 * machine holding the same snapshots adopts the same one. A snapshot that
 * covers everything another does always ranks above it.
 */
export function compareSnapshots(a: Snapshot, b: Snapshot): number {
  const weight = snapshotWeight(a) - snapshotWeight(b);
  if (weight !== 0) {
    return weight;
  }
  if (a.clock !== b.clock) {
    return a.clock - b.clock;
  }

  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** The snapshot to fold from, or null to fold from empty. */
export function chooseSnapshot(
  candidates: Iterable<Snapshot>,
  rulesVersion: string,
): Snapshot | null {
  let winner: Snapshot | null = null;
  for (const candidate of candidates) {
    // State folded under other rules cannot be reused. Its retained entries
    // still can: see `archiveEntries`.
    if (candidate.rulesVersion !== rulesVersion) {
      continue;
    }
    if (winner === null || compareSnapshots(candidate, winner) > 0) {
      winner = candidate;
    }
  }

  return winner;
}

/** True when `a` covers every entry `b` covers. */
export function dominates(a: Snapshot, b: Snapshot): boolean {
  for (const [writer, seq] of Object.entries(b.hwm)) {
    if ((a.hwm[writer] ?? 0) < seq) {
      return false;
    }
  }

  return true;
}

/**
 * Entries retained by snapshots other than the adopted one that the adopted
 * one does not cover. Folding these in is how two machines that compacted
 * independently merge without losing durable history.
 */
export function archiveEntries(
  snapshots: Iterable<Snapshot>,
  winner: Snapshot | null,
): Entry[] {
  const entries: Entry[] = [];
  for (const snapshot of snapshots) {
    if (snapshot === winner) {
      continue;
    }
    for (const retained of snapshot.entries) {
      if (winner === null || !isSubsumed(winner, retained.entry)) {
        entries.push(retained.entry);
      }
    }
  }

  return entries;
}

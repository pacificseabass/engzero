import { canonicalJson, sha256Hex } from "../../../src/engine/canonical.js";
import type { Entry, WriterId } from "../../../src/engine/entry.js";
import {
  type OrderedEntry,
  applyOrdered,
  orderEntries,
  pendingEntries,
} from "./fold/fold.js";
import {
  type FoldDump,
  MemoryFoldStore,
  type RuleRegistry,
} from "./fold/rules.js";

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

const SNAPSHOT_ID_LENGTH = 20;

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

export type TakeSnapshotInput = {
  /** The adopted snapshot, or null when folding from empty. */
  winner: Snapshot | null;
  /** Every entry known locally: raw segments plus `archiveEntries`. */
  entries: Iterable<Entry>;
  rules: RuleRegistry;
  takenBy: WriterId;
  takenAt: string;
};

/**
 * Fold what can safely be frozen on top of the adopted snapshot.
 *
 * An entry is left out, to be covered by a later snapshot, when:
 * - an earlier seq from its writer is missing, because `hwm` promises every
 *   seq up to it is covered;
 * - it still orders at or below the adopted snapshot's clock, because a rebase
 *   record is about to move it;
 * - one of its parents is being left out, because its own clock may still move.
 *
 * Returns null when there is nothing new to cover.
 */
export function takeSnapshot(input: TakeSnapshotInput): Snapshot | null {
  const { winner, rules } = input;
  const floor = winner?.clock ?? 0;
  const pending = pendingEntries(input.entries, winner);
  const ordered = orderEntries(pending);

  const byWriter = new Map<WriterId, Map<number, OrderedEntry>>();
  for (const item of ordered) {
    const seqs = byWriter.get(item.entry.writer) ?? new Map<number, OrderedEntry>();
    seqs.set(item.entry.seq, item);
    byWriter.set(item.entry.writer, seqs);
  }

  const hwm = new Map<WriterId, number>();
  for (const [writer, seqs] of byWriter) {
    let seq = winner?.hwm[writer] ?? 0;
    for (;;) {
      const next = seqs.get(seq + 1);
      if (next === undefined || next.clock <= floor) {
        break;
      }
      seq += 1;
    }
    hwm.set(writer, seq);
  }

  const byId = new Map(pending.map((entry) => [entry.id, entry]));
  const covered = (entry: Entry): boolean => entry.seq <= (hwm.get(entry.writer) ?? 0);

  for (let changed = true; changed; ) {
    changed = false;
    for (const { entry } of ordered) {
      if (!covered(entry)) {
        continue;
      }
      const blocked = entry.parents.some((parentId) => {
        const parent = byId.get(parentId);

        return parent !== undefined && !covered(parent);
      });
      if (blocked) {
        hwm.set(entry.writer, entry.seq - 1);
        changed = true;
      }
    }
  }

  const subsumed = ordered.filter((item) => covered(item.entry));
  if (subsumed.length === 0) {
    return null;
  }

  const store =
    winner === null ? new MemoryFoldStore() : MemoryFoldStore.from(winner.state);
  const alreadyCovered = winner === null ? new Set<string>() : subsumedIds(winner);
  applyOrdered(store, rules, subsumed, (id) => alreadyCovered.has(id));

  const mergedHwm: Record<WriterId, number> = { ...(winner?.hwm ?? {}) };
  for (const [writer, seq] of hwm) {
    if (seq > 0) {
      mergedHwm[writer] = seq;
    }
  }

  const clock = Math.max(floor, subsumed[subsumed.length - 1]?.clock ?? 0);
  const prev = winner?.id ?? null;
  const id = sha256Hex(
    canonicalJson({
      prev,
      hwm: mergedHwm,
      clock,
      takenBy: input.takenBy,
      takenAt: input.takenAt,
      rulesVersion: rules.version,
    }),
  ).slice(0, SNAPSHOT_ID_LENGTH);

  return {
    id,
    clock,
    takenAt: input.takenAt,
    takenBy: input.takenBy,
    rulesVersion: rules.version,
    prev,
    hwm: mergedHwm,
    state: store.dump(),
    entries: [
      ...(winner?.entries ?? []),
      ...subsumed
        .filter((item) => item.entry.tier === "durable")
        .map((item) => ({ entry: item.entry, clock: item.clock })),
    ],
  };
}

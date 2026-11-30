import { bloomAdd } from "./bloom.js";
import { canonicalJson, sha256Hex } from "./canonical.js";
import type { Entry, WriterId } from "./entry.js";
import {
  type OrderedEntry,
  applyOrdered,
  isRebaseEntry,
  readRebaseBody,
  orderEntries,
  pendingEntries,
} from "./fold/fold.js";
import { MemoryFoldStore, type RuleRegistry } from "./fold/rules.js";
import { type Snapshot, coveredBy } from "./snapshot.js";

const SNAPSHOT_ID_LENGTH = 20;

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

  const previouslyCovered = coveredBy(winner);
  const byId = new Map(pending.map((entry) => [entry.id, entry]));
  const covered = (entry: Entry): boolean => entry.seq <= (hwm.get(entry.writer) ?? 0);

  for (let changed = true; changed; ) {
    changed = false;
    for (const { entry } of ordered) {
      if (!covered(entry)) {
        continue;
      }
      // Frozen rebase records are no longer part of the ordering pre-pass.
      // Keep their mappings pending until the mapped entries are frozen too.
      const dependencies = isRebaseEntry(entry)
        ? [...entry.parents, ...Object.keys(readRebaseBody(entry)?.mapping ?? {})]
        : entry.parents;
      const blocked = dependencies.some((parentId) => {
        const parent = byId.get(parentId);

        return parent === undefined ? !previouslyCovered(parentId) : !covered(parent);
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
  applyOrdered(store, rules, subsumed, previouslyCovered);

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
    bloom: bloomAdd(
      winner?.bloom ?? [],
      subsumed.map((item) => item.entry.id),
    ),
  };
}

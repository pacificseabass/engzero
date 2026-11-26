import { sha256Hex } from "../../../src/engine/canonical.js";
import { type Entry, hostOf } from "../../../src/engine/entry.js";
import {
  type OrderedEntry,
  type RebaseBody,
  orderEntries,
  pendingEntries,
} from "./fold/fold.js";
import type { Snapshot } from "./snapshot.js";

/**
 * Entries written on `host` that the adopted snapshot does not cover and that
 * still order at or below its clock.
 *
 * A machine that folds from the snapshot applies these after it, while a fold
 * of the whole log would interleave them with entries the snapshot has
 * already frozen. Raising their clocks above the snapshot makes both agree.
 * Only the machine that wrote an entry rebases it, so each straggler gets one
 * record per snapshot.
 */
export function findStragglers(
  entries: Iterable<Entry>,
  winner: Snapshot,
  host: string,
): OrderedEntry[] {
  const pending = pendingEntries(entries, winner);

  return orderEntries(pending).filter(
    (item) => item.clock <= winner.clock && hostOf(item.entry.writer) === host,
  );
}

export type RebasePlan = {
  body: RebaseBody;
  /** Same stragglers against the same snapshot give the same key. */
  idemKey: string;
  /** Highest clock handed out. The record itself must be written above it. */
  maxClock: number;
};

/**
 * New clocks for the stragglers, above the snapshot and in their existing
 * order. Descendants are bumped at fold time, so they need no entry here.
 */
export function planRebase(
  winner: Snapshot,
  stragglers: readonly OrderedEntry[],
): RebasePlan {
  const mapping: Record<string, number> = {};
  let maxClock = winner.clock;

  stragglers.forEach((item, index) => {
    maxClock = winner.clock + 1 + index;
    mapping[item.entry.id] = maxClock;
  });

  const ids = stragglers.map((item) => item.entry.id).join(",");

  return {
    body: { snapshotId: winner.id, mapping },
    idemKey: `rebase:${winner.id}:${sha256Hex(ids).slice(0, 16)}`,
    maxClock,
  };
}

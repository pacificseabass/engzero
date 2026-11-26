import type { WriterId } from "./entry.js";

/** Total order over entries. Deterministic on every machine. */
export type OrderKey = {
  clock: number;
  writer: WriterId;
  seq: number;
};

export function compareOrder(a: OrderKey, b: OrderKey): number {
  if (a.clock !== b.clock) {
    return a.clock - b.clock;
  }
  if (a.writer !== b.writer) {
    return a.writer < b.writer ? -1 : 1;
  }

  return a.seq - b.seq;
}

/**
 * Lamport clock for a new entry: one more than everything the writer has
 * seen. `frontier` is the highest clock the writer has applied, which keeps a
 * local append from landing below entries that are already folded.
 */
export function nextClock(parentClocks: readonly number[], frontier: number): number {
  let highest = frontier;
  for (const clock of parentClocks) {
    if (clock > highest) {
      highest = clock;
    }
  }

  return highest + 1;
}

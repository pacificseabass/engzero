import type { Entry } from "../../src/engine/entry.js";
import { makeEntry } from "./builders.js";
import { type Prng, createPrng } from "./prng.js";

export type RandomLogOptions = {
  writers?: readonly string[];
  /** Number of distinct targets per kind. */
  targets?: number;
};

const DEFAULT_WRITERS = ["sim:a@alpha", "sim:b@beta", "sim:c@gamma"];

/**
 * A random log from a few writers. Most writes build on the head of their
 * target; some are written without having seen it, as a concurrent writer's
 * would be, and a few carry a clock below the frontier.
 */
export function randomLog(
  seed: number,
  size: number,
  options: RandomLogOptions = {},
): { entries: Entry[]; prng: Prng } {
  const prng = createPrng(seed);
  const writers = options.writers ?? DEFAULT_WRITERS;
  const targets = options.targets ?? 4;
  const seqs = new Map<string, number>();
  const heads = new Map<string, Entry>();
  const entries: Entry[] = [];
  let frontier = 0;

  for (let i = 0; i < size; i += 1) {
    const writer = prng.pick(writers);
    const seq = (seqs.get(writer) ?? 0) + 1;
    seqs.set(writer, seq);
    const target = `${prng.chance(0.5) ? "reg" : "list"}/${prng.int(0, targets - 1)}`;
    const head = prng.chance(0.8) ? heads.get(target) : undefined;
    const entry = makeEntry({
      writer,
      seq,
      clock: prng.chance(0.9) ? frontier + 1 : Math.max(1, frontier - prng.int(0, 3)),
      target,
      base: head?.id ?? null,
      body: { value: `v${i}`, text: `entry number ${i} on ${target}` },
      ts: new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString(),
    });
    frontier = Math.max(frontier, entry.clock);
    heads.set(target, entry);
    entries.push(entry);
  }

  return { entries, prng };
}

export function shuffled<T>(items: readonly T[], prng: Prng): T[] {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = prng.int(0, i);
    [copy[i], copy[j]] = [copy[j] as T, copy[i] as T];
  }

  return copy;
}

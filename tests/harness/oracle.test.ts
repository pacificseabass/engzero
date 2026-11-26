import { describe, expect, it } from "vitest";

import { type SimOptions, runSimulation } from "./sim.js";
import { toyAction, toyRules } from "./toyRules.js";

function scenario(seed: number, overrides: Partial<SimOptions> = {}): SimOptions {
  return {
    seed,
    rules: toyRules,
    action: toyAction(4),
    peers: 3,
    days: 120,
    cadenceDays: 7,
    retentionDays: 14,
    maxOfflineDays: 45,
    writesPerDay: 3,
    rebase: true,
    ...overrides,
  };
}

const SEEDS = [1, 2, 3, 4, 5];

describe("oracle equivalence", () => {
  it.each(SEEDS)(
    "diverges from the unpruned log without rebase (seed %i)",
    async (seed) => {
      const result = await runSimulation(scenario(seed, { rebase: false }));

      // Peers still agree with each other. What they lose is agreement with
      // a fold of the whole log, because stragglers apply after a snapshot
      // that a full fold would interleave them with.
      expect(new Set(result.peerFingerprints).size).toBe(1);
      expect(result.stats.stragglersLeft).toBeGreaterThan(0);
      expect(result.equal).toBe(false);
    },
  );

  it.each(SEEDS)("matches the unpruned log with rebase (seed %i)", async (seed) => {
    const result = await runSimulation(scenario(seed));

    expect(result.winnersAgree).toBe(true);
    expect(result.stats.stragglersLeft).toBe(0);
    expect(result.equal).toBe(true);
  });

  it.each(SEEDS)("prunes only what a snapshot covers (seed %i)", async (seed) => {
    const result = await runSimulation(scenario(seed));

    expect(result.stats.pruned).toBeGreaterThan(0);
    expect(result.stats.unsafePrunes).toBe(0);
    expect(result.stats.rebaseRecords).toBeGreaterThan(0);
    expect(result.stats.duplicateRebases).toBe(0);
  });
});

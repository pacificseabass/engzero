import { describe, expect, it } from "vitest";

import { leaseRules, leaseTarget } from "../../src/consumers/lease/leaseRules.js";
import { RuleRegistry } from "../../src/engine/fold/rules.js";
import type { Prng } from "./prng.js";
import { type SimAction, type SimOptions, runSimulation } from "./sim.js";
import { toyAction, toyRegisterRules, toyRules } from "./toyRules.js";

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

describe("oracle equivalence with leases in the timeline", () => {
  const rules = new RuleRegistry([toyRegisterRules, leaseRules]);
  const DAY_MS = 24 * 60 * 60 * 1000;

  /** Peers contend for a few resources while also writing ordinary entries. */
  function leaseAction(prng: Prng, peerIndex: number): SimAction {
    if (prng.chance(0.4)) {
      return { target: `reg/${prng.int(0, 2)}`, kind: "set", body: { value: `p${peerIndex}` } };
    }
    const target = leaseTarget(prng.pick(["branch/x", "cs/1", "pr/9"]));
    const roll = prng.next();
    if (roll < 0.5) {
      // TTLs of a few days, since the simulation moves a day at a time.
      return { target, kind: "claim", body: { ttlMs: prng.int(1, 6) * DAY_MS } };
    }

    return roll < 0.75
      ? { target, kind: "heartbeat", body: {} }
      : roll < 0.9
        ? { target, kind: "release", body: {} }
        : { target, kind: "transfer", body: { to: `sim:s${prng.int(0, 2)}@host${prng.int(0, 2)}` } };
  }

  it.each([101, 102, 103, 104, 105, 106])(
    "folds leases the same on every peer and in the unpruned log (seed %i)",
    async (seed) => {
      const result = await runSimulation({
        seed,
        rules,
        action: leaseAction,
        peers: 3,
        days: 120,
        cadenceDays: 5,
        retentionDays: 10,
        maxOfflineDays: 30,
        writesPerDay: 3,
        rebase: true,
      });

      expect(result.winnersAgree).toBe(true);
      expect(result.stats.unsafePrunes).toBe(0);
      expect(result.equal).toBe(true);
    },
  );
});

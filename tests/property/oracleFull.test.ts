import { describe, expect, it } from "vitest";

import { createPrng } from "../harness/prng.js";
import { runSimulation } from "../harness/sim.js";
import { toyAction, toyRules } from "../harness/toyRules.js";

/**
 * The oracle-equivalence suite at the PRD's full ranges: 2 to 5 machines,
 * offline windows of 1 to 120 days, a snapshot cadence of 1 to 14 days and a
 * retention of 7 to 60 days, across at least 100 seeds.
 *
 * It takes longer than the rest of the tests, so it runs under
 * `pnpm test:property`. CI runs it on every change.
 */
const SEEDS = Number(process.env.ENGZERO_PROPERTY_SEEDS ?? "120");
const enabled = process.env.ENGZERO_PROPERTY === "1";

describe.skipIf(!enabled)("oracle equivalence at full range", () => {
  it(
    `holds for ${SEEDS} random timelines`,
    async () => {
      const failures: string[] = [];
      let pruned = 0;
      let rebased = 0;

      for (let seed = 1; seed <= SEEDS; seed += 1) {
        const pick = createPrng(seed * 7919);
        const options = {
          seed,
          peers: pick.int(2, 5),
          days: pick.int(60, 240),
          cadenceDays: pick.int(1, 14),
          retentionDays: pick.int(7, 60),
          maxOfflineDays: pick.int(1, 120),
          writesPerDay: pick.int(1, 4),
        };
        const result = await runSimulation({
          ...options,
          rules: toyRules,
          action: toyAction(pick.int(2, 6)),
          rebase: true,
        });
        pruned += result.stats.pruned;
        rebased += result.stats.rebaseRecords;

        const problems = [
          result.equal ? null : "a peer differs from the unpruned log",
          result.winnersAgree ? null : "peers adopted different snapshots",
          result.stats.unsafePrunes === 0 ? null : "an uncovered entry was pruned",
          result.stats.duplicateRebases === 0 ? null : "an entry was rebased twice for one snapshot",
          result.stats.stragglersLeft === 0 ? null : "a straggler was left below the snapshot",
        ].filter((problem): problem is string => problem !== null);
        if (problems.length > 0) {
          failures.push(`${JSON.stringify(options)}: ${problems.join("; ")}`);
        }
      }

      expect(failures).toEqual([]);
      // The suite is only meaningful if the timelines exercised what it checks.
      expect(pruned).toBeGreaterThan(SEEDS * 100);
      expect(rebased).toBeGreaterThan(SEEDS);
    },
    300_000,
  );

  it("diverges on every one of 20 timelines when stragglers are not rebased", async () => {
    let diverged = 0;
    for (let seed = 1; seed <= 20; seed += 1) {
      const result = await runSimulation({
        seed,
        rules: toyRules,
        action: toyAction(4),
        peers: 3,
        days: 120,
        cadenceDays: 7,
        retentionDays: 14,
        maxOfflineDays: 45,
        writesPerDay: 3,
        rebase: false,
      });
      if (!result.equal) {
        diverged += 1;
      }
    }

    expect(diverged).toBe(20);
  }, 120_000);
});

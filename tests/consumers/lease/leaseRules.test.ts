import { describe, expect, it } from "vitest";

import {
  type LeaseState,
  holderAt,
  leaseRules,
  leaseTarget,
  resourceOf,
} from "../../../src/consumers/lease/leaseRules.js";
import type { Entry } from "../../../src/engine/entry.js";
import { fold } from "../../../src/engine/fold/fold.js";
import { RuleRegistry } from "../../../src/engine/fold/rules.js";
import { Projection } from "../../../src/engine/projection/projection.js";
import { makeEntry } from "../../harness/builders.js";
import { createPrng } from "../../harness/prng.js";
import { shuffled } from "../../harness/randomLog.js";

const rules = new RuleRegistry([leaseRules]);
const A = "claude:a@alpha";
const B = "codex:b@alpha";
const C = "claude:c@beta";
const RESOURCE = "branch/feature-x";
const TARGET = leaseTarget(RESOURCE);
const MINUTE = 60_000;
const T0 = Date.UTC(2026, 1, 1);

function at(minutes: number): string {
  return new Date(T0 + minutes * MINUTE).toISOString();
}

/** A log of lease operations, each written at a given minute. */
function leaseLog() {
  const entries: Entry[] = [];
  const seqs = new Map<string, number>();
  let clock = 0;

  const add = (writer: string, kind: string, minute: number, body: Entry["body"] = {}, target = TARGET) => {
    const seq = (seqs.get(writer) ?? 0) + 1;
    seqs.set(writer, seq);
    clock += 1;
    const entry = makeEntry({ writer, seq, clock, kind, target, ts: at(minute), body, tier: "session" });
    entries.push(entry);

    return entry;
  };
  const state = (target = TARGET) =>
    fold(entries, null, rules).store.getDoc(target) as LeaseState | undefined;
  const flags = () =>
    fold(entries, null, rules)
      .store.listFlags()
      .map((flag) => [entries.find((entry) => entry.id === flag.entryId)?.writer, flag.reason]);

  return { entries, add, state, flags };
}

describe("lease targets", () => {
  it("maps resources to targets and back", () => {
    expect(leaseTarget("cs/42")).toBe("lease/cs/42");
    expect(resourceOf("lease/migration-range/0400-0499")).toBe("migration-range/0400-0499");
  });

  it("reads the holder at a point in time", () => {
    const lease: LeaseState = {
      resource: RESOURCE,
      holder: A,
      claimedAt: at(0),
      expiresAt: at(10),
      lastHeartbeat: at(0),
      ttlMs: 10 * MINUTE,
    };

    expect(holderAt(lease, at(5))).toBe(A);
    expect(holderAt(lease, at(10))).toBeNull();
    expect(holderAt({ ...lease, holder: null }, at(5))).toBeNull();
    expect(holderAt(undefined, at(5))).toBeNull();
  });
});

describe("lease rules", () => {
  it("grants a claim on a free resource for its TTL", () => {
    const log = leaseLog();
    log.add(A, "claim", 0, { ttlMs: 10 * MINUTE });

    expect(log.state()).toEqual({
      resource: RESOURCE,
      holder: A,
      claimedAt: at(0),
      expiresAt: at(10),
      lastHeartbeat: at(0),
      ttlMs: 10 * MINUTE,
    });
    expect(log.flags()).toEqual([]);
  });

  it("flags an unrepresentable expiry and continues folding", () => {
    const log = leaseLog();
    log.add(A, "claim", 0, { ttlMs: 1e100 });
    log.add(B, "claim", 1);
    expect(log.state()?.holder).toBe(B);
    expect(log.flags()).toEqual([[A, "invalid-expiry"]]);
  });

  it("keeps the last renewal when the holder's wall clock moves backwards", () => {
    const log = leaseLog();
    log.add(A, "claim", 0);
    log.add(A, "heartbeat", 8);
    log.add(A, "heartbeat", 3);
    log.add(B, "claim", 14);
    expect(log.state()).toMatchObject({ holder: A, lastHeartbeat: at(8), expiresAt: at(18) });
  });

  it("uses a ten minute TTL when the claim does not say", () => {
    const log = leaseLog();
    log.add(A, "claim", 0);

    expect(log.state()?.expiresAt).toBe(at(10));
  });

  it("refuses a second claim while the first is live, and shows the holder", () => {
    const log = leaseLog();
    log.add(A, "claim", 0);
    const second = log.add(B, "claim", 3);
    const result = fold(log.entries, null, rules).store;

    expect(log.state()?.holder).toBe(A);
    expect(result.listFlags()).toEqual([
      {
        entryId: second.id,
        reason: "lease-held",
        detail: { resource: RESOURCE, holder: A, expiresAt: at(10) },
      },
    ]);
  });

  it("extends the lease on a heartbeat from the holder", () => {
    const log = leaseLog();
    log.add(A, "claim", 0);
    log.add(A, "heartbeat", 4);
    log.add(A, "heartbeat", 9);

    expect(log.state()).toMatchObject({ holder: A, claimedAt: at(0), expiresAt: at(19), lastHeartbeat: at(9) });
    expect(log.flags()).toEqual([]);
  });

  it("lets the claim expire at its TTL when the holder stops heartbeating", () => {
    const log = leaseLog();
    log.add(A, "claim", 0);
    log.add(A, "heartbeat", 1);

    // Still held one minute before the last heartbeat's TTL runs out.
    log.add(B, "claim", 10);
    expect(log.state()?.holder).toBe(A);
    expect(log.flags()).toEqual([[B, "lease-held"]]);

    // Free at the TTL: the next claim takes it without any takeover in prose.
    log.add(B, "claim", 11);
    expect(log.state()).toMatchObject({ holder: B, claimedAt: at(11), expiresAt: at(21) });
  });

  it("flags a late heartbeat or release from a holder whose lease ran out", () => {
    const log = leaseLog();
    log.add(A, "claim", 0);
    log.add(A, "heartbeat", 15);
    expect(log.flags()).toEqual([[A, "lease-expired"]]);
    expect(holderAt(log.state(), at(15))).toBeNull();

    // After someone else took it, the old holder is simply not the holder.
    log.add(B, "claim", 16);
    log.add(A, "heartbeat", 17);
    log.add(A, "release", 18);
    expect(log.state()?.holder).toBe(B);
    expect(log.flags()).toEqual([
      [A, "lease-expired"],
      [A, "not-holder"],
      [A, "not-holder"],
    ]);
  });

  it("frees the resource on release, and flags a release by someone else", () => {
    const log = leaseLog();
    log.add(A, "claim", 0);
    log.add(B, "release", 1);
    expect(log.state()?.holder).toBe(A);

    log.add(A, "release", 2);
    expect(log.state()).toMatchObject({ holder: null, expiresAt: at(2) });
    log.add(B, "claim", 3);
    expect(log.state()?.holder).toBe(B);
    expect(log.flags()).toEqual([[B, "not-holder"]]);
  });

  it("hands the lease over on transfer with a fresh TTL", () => {
    const log = leaseLog();
    log.add(A, "claim", 0);
    log.add(A, "transfer", 8, { to: B });

    expect(log.state()).toMatchObject({ holder: B, claimedAt: at(8), expiresAt: at(18) });
    // The new holder can heartbeat; the old one no longer can.
    log.add(B, "heartbeat", 9);
    log.add(A, "heartbeat", 9);
    expect(log.flags()).toEqual([[A, "not-holder"]]);
  });

  it("flags a transfer by a non-holder or without a recipient", () => {
    const log = leaseLog();
    log.add(A, "claim", 0);
    log.add(B, "transfer", 1, { to: C });
    log.add(A, "transfer", 2, {});

    expect(log.state()?.holder).toBe(A);
    expect(log.flags()).toEqual([
      [B, "not-holder"],
      [A, "invalid-transfer"],
    ]);
  });

  it("lets the holder claim again to extend, keeping when it first claimed", () => {
    const log = leaseLog();
    log.add(A, "claim", 0);
    log.add(A, "claim", 6, { ttlMs: 30 * MINUTE });

    expect(log.state()).toMatchObject({ holder: A, claimedAt: at(0), expiresAt: at(36), ttlMs: 30 * MINUTE });
  });

  it("keeps resources apart", () => {
    const log = leaseLog();
    log.add(A, "claim", 0);
    log.add(B, "claim", 0, {}, leaseTarget("cs/42"));

    expect(log.state()?.holder).toBe(A);
    expect(log.state(leaseTarget("cs/42"))?.holder).toBe(B);
    expect(log.flags()).toEqual([]);
  });

  it("flags kinds it does not know and stores them", () => {
    const log = leaseLog();
    log.add(A, "borrow", 0);

    expect(log.flags()).toEqual([[A, "unknown-kind"]]);
    expect(log.state()).toBeUndefined();
  });

  it("gives two claims made without seeing each other to the one that orders first", () => {
    const first = makeEntry({ writer: A, seq: 1, clock: 1, kind: "claim", target: TARGET, ts: at(0) });
    const second = makeEntry({ writer: C, seq: 1, clock: 1, kind: "claim", target: TARGET, ts: at(0) });

    for (const order of [[first, second], [second, first]]) {
      const store = fold(order, null, rules).store;
      expect((store.getDoc(TARGET) as LeaseState).holder).toBe(A);
      expect(store.listFlags().map((flag) => flag.entryId)).toEqual([second.id]);
    }
  });

  it("mirrors leases into a table that answers who holds what", () => {
    const log = leaseLog();
    log.add(A, "claim", 0);
    log.add(B, "claim", 0, {}, leaseTarget("cs/42"));
    log.add(B, "release", 1, {}, leaseTarget("cs/42"));
    const projection = new Projection({ path: ":memory:", rules });
    projection.rebuild(log.entries, null);

    expect(
      projection.all("SELECT resource, holder FROM leases WHERE holder IS NOT NULL AND expires_at > ?", at(5)),
    ).toEqual([{ resource: RESOURCE, holder: A }]);
    projection.close();
  });
});

describe("lease properties", () => {
  /**
   * Random operations from three writers over a few resources. Returns the
   * entries in log order together with the holder the rules reported after
   * each one.
   */
  function randomTimeline(seed: number) {
    const prng = createPrng(seed);
    const writers = [A, B, C];
    const resources = ["branch/x", "cs/1", "pr/9"];
    const seqs = new Map<string, number>();
    const entries: Entry[] = [];
    let minute = 0;

    for (let i = 0; i < 300; i += 1) {
      minute += prng.int(0, 4);
      const writer = prng.pick(writers);
      const seq = (seqs.get(writer) ?? 0) + 1;
      seqs.set(writer, seq);
      const roll = prng.next();
      const kind = roll < 0.4 ? "claim" : roll < 0.7 ? "heartbeat" : roll < 0.85 ? "release" : "transfer";
      entries.push(
        makeEntry({
          writer,
          seq,
          clock: i + 1,
          kind,
          target: leaseTarget(prng.pick(resources)),
          ts: at(minute),
          body:
            kind === "transfer"
              ? { to: prng.pick(writers) }
              : kind === "claim"
                ? { ttlMs: prng.int(2, 12) * MINUTE }
                : {},
        }),
      );
    }

    return { entries, prng };
  }

  it.each([1, 2, 3, 4, 5, 6, 7, 8])(
    "never has two live holders of one resource (seed %i)",
    (seed) => {
      const { entries } = randomTimeline(seed);
      // An independent bookkeeper: for each resource, who holds it and until
      // when, changed only by entries the rules did not flag.
      const holding = new Map<string, { holder: string; until: string }>();
      const flagged = new Set(fold(entries, null, rules).store.listFlags().map((flag) => flag.entryId));
      let granted = 0;

      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i] as Entry;
        const state = fold(entries.slice(0, i + 1), null, rules).store.getDoc(entry.target) as
          | LeaseState
          | undefined;
        const before = holding.get(entry.target);
        const live = before !== undefined && before.until > entry.ts ? before.holder : null;

        if (!flagged.has(entry.id) && (entry.kind === "claim" || entry.kind === "transfer")) {
          // Whoever acts on a held resource without a flag must be its holder.
          expect(live === null || live === entry.writer).toBe(true);
          granted += 1;
        }
        if (flagged.has(entry.id) && entry.kind === "claim") {
          expect(live).not.toBeNull();
          expect(live).not.toBe(entry.writer);
        }
        if (state !== undefined && state.holder !== null) {
          holding.set(entry.target, { holder: state.holder, until: state.expiresAt });
        } else {
          holding.delete(entry.target);
        }
      }

      expect(granted).toBeGreaterThan(10);
    },
  );

  it.each([11, 12, 13])("folds to the same leases whatever order entries arrive in (seed %i)", (seed) => {
    const { entries, prng } = randomTimeline(seed);

    expect(fold(shuffled(entries, prng), null, rules).store.fingerprint()).toBe(
      fold(entries, null, rules).store.fingerprint(),
    );
  });
});

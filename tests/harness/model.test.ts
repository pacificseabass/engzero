import { describe, expect, it } from "vitest";

import { makeEntry } from "./builders.js";
import { compareOrder, nextClock } from "./model/clock.js";
import { deriveEntryId, hostOf, prefixOf } from "./model/entry.js";
import {
  REBASE_KIND,
  REBASE_TARGET,
  fold,
  orderEntries,
} from "./model/fold/fold.js";
import { RuleRegistry } from "./model/fold/rules.js";
import { isPrunable } from "./model/prune.js";
import { findStragglers, planRebase } from "./model/rebase.js";
import {
  archiveEntries,
  chooseSnapshot,
  compareSnapshots,
  dominates,
  takeSnapshot,
} from "./model/snapshot.js";
import { toyRules } from "./toyRules.js";

const A = "sim:a@alpha";
const B = "sim:b@beta";
const NOW = "2026-03-01T00:00:00.000Z";

function snapshotOf(entries: Parameters<typeof takeSnapshot>[0]["entries"], winner = null as ReturnType<typeof takeSnapshot>) {
  const snapshot = takeSnapshot({
    winner,
    entries,
    rules: toyRules,
    takenBy: A,
    takenAt: NOW,
  });
  if (snapshot === null) {
    throw new Error("Expected a snapshot.");
  }

  return snapshot;
}

describe("entry identity and order", () => {
  it("derives the same id for the same writer and idempotency key", () => {
    expect(deriveEntryId(A, "k1")).toBe(deriveEntryId(A, "k1"));
    expect(deriveEntryId(A, "k1")).not.toBe(deriveEntryId(A, "k2"));
    expect(deriveEntryId(A, "k1")).not.toBe(deriveEntryId(B, "k1"));
    expect(deriveEntryId(A, "k1")).toMatch(/^[0-9a-f]{20}$/);
  });

  it("reads the host and target prefix", () => {
    expect(hostOf("daemon:sync:s1@tlaloc")).toBe("tlaloc");
    expect(prefixOf("ledger/cs_1/events")).toBe("ledger");
    expect(prefixOf("ledger")).toBe("ledger");
  });

  it("orders by clock, then writer, then seq", () => {
    const keys = [
      { clock: 2, writer: A, seq: 1 },
      { clock: 1, writer: B, seq: 9 },
      { clock: 1, writer: A, seq: 2 },
      { clock: 1, writer: A, seq: 1 },
    ];

    expect(keys.sort(compareOrder)).toEqual([
      { clock: 1, writer: A, seq: 1 },
      { clock: 1, writer: A, seq: 2 },
      { clock: 1, writer: B, seq: 9 },
      { clock: 2, writer: A, seq: 1 },
    ]);
  });

  it("puts a new entry above its parents and the applied frontier", () => {
    expect(nextClock([], 0)).toBe(1);
    expect(nextClock([3, 7], 5)).toBe(8);
    expect(nextClock([3], 40)).toBe(41);
  });
});

describe("fold", () => {
  it("does not depend on input order or duplicates", () => {
    const first = makeEntry({ writer: A, seq: 1, clock: 1, body: { value: "a1" } });
    const second = makeEntry({ writer: B, seq: 1, clock: 1, body: { value: "b1" } });
    const third = makeEntry({
      writer: A,
      seq: 2,
      clock: 2,
      base: second.id,
      body: { value: "a2" },
    });

    const forward = fold([first, second, third], null, toyRules);
    const shuffled = fold([third, second, first, second, third], null, toyRules);

    expect(shuffled.store.fingerprint()).toBe(forward.store.fingerprint());
    expect(forward.frontier).toBe(2);
    expect(forward.store.getDoc("reg/0")).toEqual({ value: "a2", by: third.id });
  });

  it("records one conflict for two writes that saw the same head, then resolves it", () => {
    const first = makeEntry({ writer: A, seq: 1, clock: 1, body: { value: "a1" } });
    const second = makeEntry({ writer: B, seq: 1, clock: 1, body: { value: "b1" } });

    const concurrent = fold([first, second], null, toyRules);
    expect(concurrent.store.listConflicts()).toEqual([
      {
        entryId: second.id,
        target: "reg/0",
        expectedBase: null,
        actualHead: first.id,
        resolvedBy: null,
      },
    ]);

    const settled = makeEntry({ writer: A, seq: 2, clock: 2, base: second.id });
    const after = fold([first, second, settled], null, toyRules);
    expect(after.store.listConflicts()).toMatchObject([{ resolvedBy: settled.id }]);
  });

  it("flags an entry whose parent has not been applied", () => {
    const orphan = makeEntry({ writer: A, seq: 1, clock: 5, base: "missing" });

    expect(fold([orphan], null, toyRules).store.listFlags()).toEqual([
      { entryId: orphan.id, reason: "unknown-parent", detail: { parents: ["missing"] } },
    ]);
  });

  it("stores and flags targets no rule set owns", () => {
    const entry = makeEntry({ writer: A, seq: 1, clock: 1, target: "mystery/x" });
    const result = fold([entry], null, toyRules);

    expect(result.store.getHead("mystery/x")).toEqual({ entryId: entry.id, clock: 1 });
    expect(result.store.listFlags()).toEqual([
      { entryId: entry.id, reason: "unknown-prefix", detail: { prefix: "mystery" } },
    ]);
  });

  it("rejects two rule sets for one prefix", () => {
    const rule = { prefix: "reg", version: "1", apply: () => undefined };

    expect(() => new RuleRegistry([rule, rule])).toThrow(/Duplicate rule set/);
  });
});

describe("ordering with rebase", () => {
  const early = makeEntry({ writer: B, seq: 1, clock: 2, target: "list/0" });
  const child = makeEntry({
    writer: A,
    seq: 1,
    clock: 3,
    target: "list/0",
    base: early.id,
  });
  const rebase = (snapshotId: string, clock: number) =>
    makeEntry({
      writer: B,
      seq: 2,
      clock: 50,
      target: REBASE_TARGET,
      kind: REBASE_KIND,
      body: { snapshotId, mapping: { [early.id]: clock } },
    });

  it("applies a rebase record and bumps descendants", () => {
    const ordered = orderEntries([child, early, rebase("snap", 20)]);
    const clocks = new Map(ordered.map((item) => [item.entry.id, item.clock]));

    expect(clocks.get(early.id)).toBe(20);
    // The child keeps following its parent.
    expect(clocks.get(child.id)).toBe(21);
  });

  it("takes the highest clock when two records move the same entry", () => {
    const second = { ...rebase("other", 35), seq: 3, id: "second-record" };
    const ordered = orderEntries([child, early, rebase("snap", 20), second]);
    const clocks = new Map(ordered.map((item) => [item.entry.id, item.clock]));

    expect(clocks.get(early.id)).toBe(35);
    expect(clocks.get(child.id)).toBe(36);
  });

  it("keeps one writer's entries in the order it wrote them", () => {
    const one = makeEntry({ writer: B, seq: 1, clock: 2, target: "list/0" });
    const two = makeEntry({ writer: B, seq: 2, clock: 3, target: "list/1" });
    const record = makeEntry({
      writer: B,
      seq: 3,
      clock: 50,
      target: REBASE_TARGET,
      kind: REBASE_KIND,
      body: { snapshotId: "snap", mapping: { [one.id]: 30 } },
    });

    const ordered = orderEntries([one, two, record]);

    expect(ordered.map((item) => [item.entry.seq, item.clock])).toEqual([
      [1, 30],
      [2, 31],
      [3, 50],
    ]);
  });
});

describe("snapshot", () => {
  const a1 = makeEntry({ writer: A, seq: 1, clock: 1, body: { value: "a1" } });
  const b1 = makeEntry({ writer: B, seq: 1, clock: 2, base: a1.id, body: { value: "b1" } });
  const a2 = makeEntry({ writer: A, seq: 2, clock: 3, base: b1.id, body: { value: "a2" } });
  const b2 = makeEntry({ writer: B, seq: 2, clock: 4, target: "list/0", body: { value: "x" } });

  it("gives the same state as folding the whole log", () => {
    const snapshot = snapshotOf([a1, b1]);
    const whole = fold([a1, b1, a2, b2], null, toyRules);
    const resumed = fold([a1, b1, a2, b2], snapshot, toyRules);

    expect(snapshot.hwm).toEqual({ [A]: 1, [B]: 1 });
    expect(snapshot.clock).toBe(2);
    expect(resumed.ordered.map((item) => item.entry.id)).toEqual([a2.id, b2.id]);
    expect(resumed.store.fingerprint()).toBe(whole.store.fingerprint());
  });

  it("builds on the adopted snapshot and records its lineage", () => {
    const first = snapshotOf([a1, b1]);
    const second = snapshotOf([a2, b2], first);

    expect(second.prev).toBe(first.id);
    expect(second.hwm).toEqual({ [A]: 2, [B]: 2 });
    expect(second.entries.map((retained) => retained.entry.id)).toEqual([
      a1.id,
      b1.id,
      a2.id,
      b2.id,
    ]);
    expect(dominates(second, first)).toBe(true);
    expect(dominates(first, second)).toBe(false);
    expect(compareSnapshots(second, first)).toBeGreaterThan(0);
    expect(chooseSnapshot([first, second], toyRules.version)).toBe(second);
    expect(chooseSnapshot([first, second], "other-rules")).toBeNull();
  });

  it("returns null when nothing new can be covered", () => {
    const first = snapshotOf([a1, b1]);

    expect(
      takeSnapshot({ winner: first, entries: [a1, b1], rules: toyRules, takenBy: A, takenAt: NOW }),
    ).toBeNull();
  });

  it("stops at a missing seq, and at an entry whose parent is left out", () => {
    // a2 is missing, so a3 cannot be covered; b3 depends on a3.
    const a3 = makeEntry({ writer: A, seq: 3, clock: 5, target: "list/0" });
    const b3 = makeEntry({ writer: B, seq: 3, clock: 6, target: "list/0", base: a3.id });
    const snapshot = snapshotOf([a1, b1, b2, a3, b3]);

    expect(snapshot.hwm).toEqual({ [A]: 1, [B]: 2 });
  });

  it("leaves out an entry that still orders at or below the adopted snapshot", () => {
    const first = snapshotOf([a1, b1, a2]);
    // Written while offline with a clock the snapshot has already passed.
    const late = makeEntry({ writer: B, seq: 2, clock: 2, target: "list/0" });

    expect(
      takeSnapshot({
        winner: first,
        entries: [a1, b1, a2, late],
        rules: toyRules,
        takenBy: A,
        takenAt: NOW,
      }),
    ).toBeNull();

    const stragglers = findStragglers([a1, b1, a2, late], first, "beta");
    expect(stragglers.map((item) => item.entry.id)).toEqual([late.id]);
    expect(findStragglers([a1, b1, a2, late], first, "alpha")).toEqual([]);

    const plan = planRebase(first, stragglers);
    expect(plan.body).toEqual({ snapshotId: first.id, mapping: { [late.id]: 4 } });
    expect(plan.maxClock).toBe(4);
    expect(planRebase(first, stragglers).idemKey).toBe(plan.idemKey);

    const record = makeEntry({
      writer: B,
      seq: 3,
      clock: 5,
      target: REBASE_TARGET,
      kind: REBASE_KIND,
      body: plan.body,
    });
    const second = snapshotOf([late, record], first);
    expect(second.hwm).toEqual({ [A]: 2, [B]: 3 });
    expect(second.entries.find((retained) => retained.entry.id === late.id)?.clock).toBe(4);
  });

  it("keeps only durable entries, and offers them to a snapshot that lacks them", () => {
    const beat = makeEntry({ writer: A, seq: 3, clock: 5, target: "list/1", tier: "ephemeral" });
    const mine = snapshotOf([a1, b1, a2, beat]);
    const theirs = snapshotOf([a1]);

    expect(mine.entries.map((retained) => retained.entry.id)).toEqual([a1.id, b1.id, a2.id]);
    expect(archiveEntries([mine, theirs], theirs).map((entry) => entry.id)).toEqual([
      b1.id,
      a2.id,
    ]);
    expect(archiveEntries([mine, theirs], mine)).toEqual([]);
  });
});

describe("prune", () => {
  const old = makeEntry({ writer: A, seq: 1, clock: 1, ts: "2026-01-01T00:00:00.000Z" });
  const recent = makeEntry({ writer: A, seq: 2, clock: 2, ts: "2026-02-27T00:00:00.000Z" });
  const beat = makeEntry({
    writer: A,
    seq: 3,
    clock: 3,
    ts: "2026-02-27T00:00:00.000Z",
    tier: "ephemeral",
    target: "list/0",
  });
  const uncovered = makeEntry({ writer: A, seq: 4, clock: 4, ts: "2026-01-01T00:00:00.000Z" });
  const snapshot = snapshotOf([old, recent, beat]);
  const now = Date.parse(NOW);
  const retention = 30 * 24 * 60 * 60 * 1000;

  it("needs both a covering snapshot and age", () => {
    expect(isPrunable(old, snapshot, now, retention)).toBe(true);
    expect(isPrunable(recent, snapshot, now, retention)).toBe(false);
    expect(isPrunable(uncovered, snapshot, now, retention)).toBe(false);
    expect(isPrunable(old, null, now, retention)).toBe(false);
  });

  it("lets ephemeral entries go as soon as they are covered", () => {
    expect(isPrunable(beat, snapshot, now, retention)).toBe(true);
  });
});

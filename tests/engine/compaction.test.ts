import { readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { ledgerTarget } from "../../src/consumers/ledger/ledgerTypes.js";
import { type BloomFilter, bloomAdd, bloomMatcher, createBloom } from "../../src/engine/bloom.js";
import { isRebaseEntry, readRebaseBody } from "../../src/engine/fold/fold.js";
import { FsSegmentStore } from "../../src/engine/segments/fsSegmentStore.js";
import { createLogFixture } from "../helpers/logFixture.js";

type Fixture = Awaited<ReturnType<typeof createLogFixture>>;
const fixtures: Fixture[] = [];
const DAY = 24 * 60 * 60 * 1000;

afterEach(async () => {
  await Promise.all(fixtures.map((fixture) => fixture.cleanup()));
  fixtures.length = 0;
});

async function fixture(): Promise<Fixture> {
  const created = await createLogFixture();
  fixtures.push(created);

  return created;
}

/** A project, a change set, and a few entries of each kind. */
async function seeded(target: Fixture | ReturnType<Fixture["open"]>, goal = "Compact me") {
  await target.projects.init({ projectId: "demo" }).catch(() => undefined);
  const created = await target.changeSets.create({ projectId: "demo", goal, source: "cli" });
  await target.changeSets.setStatus(created.id, "planning");
  await target.changeSets.addPlanItem(created.id, "First");
  await target.changeSets.appendEvent(created.id, { type: "decision", message: "Use snapshots" });
  await target.changeSets.addValidation(created.id, { kind: "test", verdict: "passed", summary: "ok" });

  return created.id;
}

async function segmentCount(logDir: string): Promise<number> {
  let count = 0;
  for (const dir of await readdir(logDir)) {
    if (dir !== "__snapshot__") {
      count += (await readdir(join(logDir, dir))).length;
    }
  }

  return count;
}

describe("Bloom filter", () => {
  it("never misses an id it was given, and wrongly matches about one in a hundred", () => {
    const ids = Array.from({ length: 5000 }, (_, index) => `member-${index}`);
    const has = bloomMatcher(bloomAdd([createBloom(ids.length)], ids));

    expect(ids.every(has)).toBe(true);
    let falsePositives = 0;
    for (let index = 0; index < 20_000; index += 1) {
      if (has(`stranger-${index}`)) {
        falsePositives += 1;
      }
    }
    expect(falsePositives / 20_000).toBeLessThan(0.02);
    expect(falsePositives).toBeGreaterThan(0);
  });

  it("starts a larger filter when one fills, keeping every earlier id", () => {
    let filters: BloomFilter[] = [];
    const all: string[] = [];
    for (let batch = 0; batch < 5; batch += 1) {
      const ids = Array.from({ length: 900 }, (_, index) => `b${batch}-${index}`);
      all.push(...ids);
      filters = bloomAdd(filters, ids);
    }
    const has = bloomMatcher(filters);

    expect(filters.length).toBeGreaterThan(1);
    expect(filters.map((filter) => filter.capacity)).toEqual(
      [...filters.map((filter) => filter.capacity)].sort((a, b) => a - b),
    );
    expect(all.every(has)).toBe(true);
    expect(bloomMatcher([])("anything")).toBe(false);
  });

  it("does not change the filters it was given", () => {
    const original = [createBloom(1024)];
    const before = JSON.stringify(original);

    bloomAdd(original, ["a", "b"]);

    expect(JSON.stringify(original)).toBe(before);
  });
});

describe("Engine.compact", () => {
  it("takes a snapshot without changing what is read back", async () => {
    const fx = await fixture();
    const id = await seeded(fx);
    const before = {
      changeSet: await fx.changeSets.get(id, { all: true }),
      flags: await fx.engine.flags(),
      entries: await fx.engine.count(),
    };

    const result = await fx.engine.compact();

    expect(result.snapshot).toMatchObject({ covered: before.entries, retained: before.entries });
    expect(result.prunedSegments).toBe(0);
    expect(await readdir(join(fx.paths.log, "__snapshot__"))).toHaveLength(1);
    expect({
      changeSet: await fx.changeSets.get(id, { all: true }),
      flags: await fx.engine.flags(),
      entries: await fx.engine.count(),
    }).toEqual(before);
    expect((await fx.engine.status()).snapshot?.id).toBe(result.snapshot?.id);
    // Nothing new to cover the second time.
    expect((await fx.engine.compact()).snapshot).toBeNull();
  });

  it("builds each snapshot on the last and removes the one it replaces", async () => {
    const fx = await fixture();
    const id = await seeded(fx);
    const first = await fx.engine.compact();
    await fx.changeSets.appendEvent(id, { type: "note", message: "after the first snapshot" });

    const second = await fx.engine.compact();

    expect(second.removedSnapshots).toBe(1);
    expect(second.snapshot?.clock).toBeGreaterThan(first.snapshot?.clock as number);
    expect(await readdir(join(fx.paths.log, "__snapshot__"))).toHaveLength(1);
    expect((await fx.changeSets.get(id, { all: true }))?.events.at(-1)?.message).toBe(
      "after the first snapshot",
    );
  });

  it("prunes aged segments and still serves their history from the snapshot", async () => {
    const fx = await fixture();
    const id = await seeded(fx);
    await fx.engine.close();
    const reopened = fx.open();
    const before = await reopened.changeSets.get(id, { all: true });
    const segmentsBefore = await segmentCount(fx.paths.log);

    // Not old enough yet: covered, and kept.
    expect((await reopened.engine.compact()).prunedSegments).toBe(0);
    fx.clock.advance(40 * DAY);
    await reopened.changeSets.appendEvent(id, { type: "note", message: "much later" });
    const result = await reopened.engine.compact();

    expect(result.prunedSegments).toBeGreaterThan(0);
    expect(await segmentCount(fx.paths.log)).toBeLessThan(segmentsBefore + 1);
    const after = await reopened.changeSets.get(id, { all: true });
    expect(after?.events.slice(0, -1)).toEqual(before?.events);
    expect(after?.testsRun).toEqual(before?.testsRun);

    // Deleting the index now rebuilds it from the snapshot and what is left.
    await reopened.engine.close();
    for (const suffix of ["", "-wal", "-shm"]) {
      await rm(`${fx.paths.index}${suffix}`, { force: true });
    }
    const rebuilt = fx.open();
    expect(await rebuilt.changeSets.get(id, { all: true })).toEqual(after);
    // The writer's next seq still follows on, though its old segments are gone.
    const next = await rebuilt.engine.emit({ target: ledgerTarget(id, "events"), kind: "note" });
    expect(next.entry.seq).toBeGreaterThan(5);
    expect((await rebuilt.changeSets.get(id))?.eventCount).toBe((after?.eventCount as number) + 1);
  });

  it("restores a damaged cached snapshot before pruning its only raw copy", async () => {
    const fx = await fixture();
    const original = await fx.engine.emit({ target: "notes/one", kind: "note" });
    await fx.engine.close();
    const compacting = fx.open().engine;
    await compacting.emit({ target: "notes/two", kind: "note" });
    await compacting.compact({ keepSegments: true });
    const dir = join(fx.paths.log, "__snapshot__");
    const [name] = await readdir(dir);
    await writeFile(join(dir, name), "incomplete delivery");

    fx.clock.advance(DAY);
    expect((await compacting.compact({ retentionMs: 0 })).prunedSegments).toBe(1);
    const recovered = fx.open({}, "fresh-index").engine;
    expect((await recovered.entry(original.entry.id))?.entry).toEqual(original.entry);
  });

  it("keeps every writer's newest segment, however old", async () => {
    const fx = await fixture();
    await seeded(fx);
    await fx.engine.close();
    const reopened = fx.open();
    fx.clock.advance(400 * DAY);

    await reopened.engine.compact();

    for (const dir of (await readdir(fx.paths.log)).filter((name) => name !== "__snapshot__")) {
      expect((await readdir(join(fx.paths.log, dir))).length).toBeGreaterThanOrEqual(1);
    }
  });

  it("keeps the last sequence when a crash leaves a new empty open segment", async () => {
    const fx = await fixture();
    await fx.engine.emit({ target: "notes/a", kind: "note" });
    await fx.engine.close();
    const dir = join(fx.paths.log, "test~s1@alpha");
    await writeFile(join(dir, "00000002.ndjson.open"), "");
    fx.clock.advance(60 * DAY);
    const janitor = fx.open();
    await janitor.engine.compact();
    await janitor.engine.tidy(0);
    await janitor.engine.close();
    const result = await fx.open().engine.emit({ target: "notes/b", kind: "note" });
    expect(result.entry.seq).toBe(2);
  });

  it("drops ephemeral entries once covered and keeps what they did", async () => {
    const fx = await fixture();
    await fx.leases.claim("cs/1", { ttlMs: 3 * DAY });
    await fx.leases.heartbeat("cs/1");
    await fx.leases.heartbeat("cs/1");
    const before = await fx.leases.get("cs/1");
    expect(await fx.engine.count({ target: "lease/cs/1" })).toBe(3);

    const result = await fx.engine.compact();

    // Lease entries are not durable, so the snapshot keeps their effect only.
    expect(result.snapshot).toMatchObject({ covered: 3, retained: 0 });
    expect(await fx.engine.count({ target: "lease/cs/1" })).toBe(0);
    expect(await fx.leases.get("cs/1")).toEqual(before);
    expect((await fx.leases.who()).map((lease) => lease.resource)).toEqual(["cs/1"]);
    // The next heartbeat follows a parent the snapshot dropped. That parent
    // is known to have been folded in, so nothing is flagged.
    const next = await fx.leases.heartbeat("cs/1");
    expect(next).toMatchObject({ held: true, flags: [] });
    expect(await fx.engine.flags({ reason: "unknown-parent" })).toEqual([]);
  });

  it("can take the snapshot without deleting anything", async () => {
    const fx = await fixture();
    await seeded(fx);
    await fx.engine.close();
    const reopened = fx.open();
    fx.clock.advance(400 * DAY);
    const segments = await segmentCount(fx.paths.log);

    const result = await reopened.engine.compact({ keepSegments: true });

    expect(result.snapshot).not.toBeNull();
    expect(result.prunedSegments).toBe(0);
    expect(await segmentCount(fx.paths.log)).toBe(segments);
    await reopened.engine.emit({ target: "notes/new", kind: "note" });
    const next = await reopened.engine.compact({ keepSegments: true });
    expect(next.removedSnapshots).toBe(0);
    expect(await readdir(join(fx.paths.log, "__snapshot__"))).toHaveLength(2);
  });

  it("is adopted by another session's index without that session compacting", async () => {
    const fx = await fixture();
    const id = await seeded(fx);
    const other = fx.open({ session: "s2" });
    const before = await other.changeSets.get(id, { all: true });

    const result = await fx.engine.compact();
    await other.engine.sync();

    expect((await other.engine.status()).snapshot?.id).toBe(result.snapshot?.id);
    expect(await other.changeSets.get(id, { all: true })).toEqual(before);
  });
});

describe("rebase after a snapshot this machine missed", () => {
  it("moves a returning machine's entries above the snapshot, with one record", async () => {
    const fx = await fixture();
    const id = await seeded(fx);
    // Closing publishes this machine's segment, as ending a session does.
    await fx.engine.close();

    // A second machine with its own index, sharing only the log directory.
    // It syncs, then goes away and writes a few entries nobody else sees:
    // another host's open segment is not read.
    const away = fx.open({ host: "laptop", session: "l1" }, "laptop-state");
    await away.changeSets.setStatus(id, "failed");
    await away.changeSets.appendEvent(id, { type: "note", message: "written while away" });

    // Meanwhile the first machine carries on, snapshots, and prunes.
    const working = fx.open();
    for (let index = 0; index < 5; index += 1) {
      await working.changeSets.appendEvent(id, { type: "note", message: `at home ${index}` });
    }
    await working.changeSets.setStatus(id, "executing");
    await working.engine.close();
    const home = fx.open();
    fx.clock.advance(40 * DAY);
    const compacted = await home.engine.compact();
    expect(compacted.prunedSegments).toBeGreaterThan(0);

    // The laptop comes back: its segment becomes visible, and it sees the snapshot.
    await away.engine.close();
    const back = fx.open({ host: "laptop", session: "l2" }, "laptop-state");
    const synced = await back.engine.sync();
    expect(synced.rebased).toBe(2);
    await back.engine.close();

    // Both machines now fold to the same thing: the laptop's status change
    // orders after the snapshot, so it is the current status on both.
    await home.engine.sync();
    const again = fx.open({ host: "laptop", session: "l3" }, "laptop-state");
    const atHome = await home.changeSets.get(id, { all: true });
    const onLaptop = await again.changeSets.get(id, { all: true });
    expect(onLaptop).toEqual(atHome);
    expect(atHome?.status).toBe("failed");
    expect(atHome?.events.map((event) => event.message).slice(-2)).toEqual([
      "Status changed to failed",
      "written while away",
    ]);

    // One record, written by the laptop's own system writer, naming the snapshot.
    const records = (await home.engine.query({ target: "sys/rebase", limit: 10 })).entries.filter(
      (item) => isRebaseEntry(item.entry),
    );
    expect(records).toHaveLength(1);
    expect(records[0]?.entry.writer).toBe("engzero:sys@laptop");
    const body = readRebaseBody(records[0]!.entry);
    expect(body?.snapshotId).toBe(compacted.snapshot?.id);
    expect(
      Object.values(body?.mapping ?? {}).every((clock) => clock > (compacted.snapshot?.clock ?? 0)),
    ).toBe(true);
    // Syncing again writes no second record.
    expect((await again.engine.sync()).rebased).toBe(0);
    expect((await home.engine.sync()).rebased).toBe(0);
  });

  it("finishes a rebase that was written but never folded", async () => {
    const fx = await fixture();
    const id = await seeded(fx);
    await fx.engine.close();
    const away = fx.open({ host: "laptop", session: "l1" }, "laptop-state");
    await away.changeSets.appendEvent(id, { type: "note", message: "written while away" });
    const home = fx.open();
    await home.changeSets.appendEvent(id, { type: "note", message: "at home" });
    await home.engine.compact();
    await away.engine.close();

    // Interrupt the writer after the append but before the engine can refold.
    const back = fx.open({ host: "laptop", session: "l2" }, "laptop-state");
    const append = FsSegmentStore.prototype.append;
    const crash = vi.spyOn(FsSegmentStore.prototype, "append").mockImplementationOnce(async function (
      this: FsSegmentStore, writer, id, make,
    ) {
      const result = await append.call(this, writer, id, make);
      expect(isRebaseEntry(result.entry)).toBe(true);
      throw new Error("stopped after rebase append");
    });
    try {
      await expect(back.engine.sync()).rejects.toThrow("stopped after rebase append");
    } finally {
      crash.mockRestore();
    }
    await back.engine.close();
    for (const suffix of ["", "-wal", "-shm"]) {
      await rm(`${join(fx.rootPath, "laptop-state", "index.sqlite")}${suffix}`, { force: true });
    }

    const recovered = fx.open({ host: "laptop", session: "l3" }, "laptop-state");
    const result = await recovered.engine.sync();

    // The record is already in the log, so nothing is rebased a second time.
    expect(result.rebased).toBe(0);
    await home.engine.sync();
    expect(await recovered.changeSets.get(id, { all: true })).toEqual(
      await home.changeSets.get(id, { all: true }),
    );
    expect((await home.engine.query({ target: "sys/rebase", limit: 10 })).entries).toHaveLength(1);
  });
});

import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { ChangeSetService } from "../../src/consumers/ledger/changeSetService.js";
import { LedgerNotes } from "../../src/consumers/ledger/ledgerNotes.js";
import { LogProjectOperations } from "../../src/consumers/ledger/projectOperations.js";
import { LeaseService } from "../../src/consumers/lease/leaseService.js";
import { Engine } from "../../src/engine/engine.js";
import { FsSegmentStore } from "../../src/engine/segments/fsSegmentStore.js";
import { Syncer } from "../../src/engine/sync/syncer.js";
import { createRules, logStatePaths } from "../../src/runtime/createRuntime.js";
import { VaultRegistry } from "../../src/vaults/vaultRegistry.js";
import { createPrng } from "../harness/prng.js";
import { createLogFixture, testClock } from "../helpers/logFixture.js";
import {
  type Replica,
  deliver,
  deliverPartial,
  deliverWhole,
  exchange,
  recordDeletions,
  replica,
  syncable,
} from "../helpers/replication.js";

type Fixture = Awaited<ReturnType<typeof createLogFixture>>;
const fixtures: Fixture[] = [];
const engines: Engine[] = [];
const DAY = 24 * 60 * 60 * 1000;

afterEach(async () => {
  await Promise.all(engines.map((engine) => engine.close().catch(() => undefined)));
  engines.length = 0;
  await Promise.all(fixtures.map((fixture) => fixture.cleanup()));
  fixtures.length = 0;
});

/**
 * Machines that each have their own state directory and vault, and share
 * nothing but what `exchange` copies between their log directories.
 */
async function machines(names: string[]) {
  const fx = await createLogFixture();
  fixtures.push(fx);
  await fx.engine.close();
  const clock = testClock();

  const build = (host: string) => {
    const paths = logStatePaths(join(fx.rootPath, `${host}-state`));
    const vaults = new VaultRegistry([
      {
        id: "agent",
        label: "Agent",
        rootPath: join(fx.rootPath, `${host}-vault`),
        capabilities: ["read", "write", "append"],
      },
    ]);
    const open = (session = "s1") => {
      const engine = new Engine({
        store: new FsSegmentStore({ root: paths.log, lockDir: paths.locks, host, idleCloseMs: 0 }),
        indexPath: paths.index,
        rules: createRules(),
        writer: { client: "claude", session, host },
        now: clock.now,
        captureCause: async () => ({}),
      });
      engines.push(engine);
      new LedgerNotes(engine, vaults).attach();

      return {
        engine,
        changeSets: new ChangeSetService(engine, clock.now),
        projects: new LogProjectOperations(engine, vaults),
        leases: new LeaseService(engine, { now: clock.peek, heartbeatMs: 0 }),
      };
    };

    return { host, paths, vaultPath: join(fx.rootPath, `${host}-vault`), sync: replica(paths.log), open };
  };

  return { clock, rootPath: fx.rootPath, machines: Object.fromEntries(names.map((name) => [name, build(name)])) };
}

/** Publish a session's writes (close its segment) and return a fresh session. */
async function publish<T extends { engine: Engine }>(session: T, reopen: () => T): Promise<T> {
  await session.engine.close();

  return reopen();
}

describe("two machines syncing a log directory", () => {
  it("merges an hour of offline edits to one change set with no loss and one callout", async () => {
    const { machines: m } = await machines(["beelink", "laptop"]);
    const beelink = m.beelink!;
    const laptop = m.laptop!;

    // Set up on the beelink, then sync so both start from the same place.
    let home = beelink.open();
    await home.projects.init({ projectId: "demo" });
    const created = await home.changeSets.create({ projectId: "demo", goal: "Shared work", source: "mcp" });
    await home.changeSets.setStatus(created.id, "planning");
    home = await publish(home, () => beelink.open("s2"));
    await exchange(beelink.sync, laptop.sync);
    let away = laptop.open();
    await away.engine.sync();
    expect((await away.changeSets.get(created.id))?.status).toBe("planning");

    // Offline: both keep working on the same change set.
    for (let index = 0; index < 4; index += 1) {
      await home.changeSets.appendEvent(created.id, { type: "note", message: `beelink ${index}` });
      await away.changeSets.appendEvent(created.id, { type: "note", message: `laptop ${index}` });
    }
    await home.changeSets.addPlanItem(created.id, "From the beelink");
    await away.changeSets.addPlanItem(created.id, "From the laptop");
    await home.changeSets.addFileChanged(created.id, "src/shared.ts");
    await away.changeSets.addFileChanged(created.id, "src/shared.ts");
    // And both move the status, without seeing each other.
    await home.changeSets.setStatus(created.id, "executing");
    await away.changeSets.setStatus(created.id, "failed");

    // Reconnect.
    home = await publish(home, () => beelink.open("s3"));
    away = await publish(away, () => laptop.open("s2"));
    await exchange(beelink.sync, laptop.sync);
    await home.engine.sync();
    await away.engine.sync();

    const atHome = await home.changeSets.get(created.id, { all: true });
    const onLaptop = await away.changeSets.get(created.id, { all: true });
    expect(onLaptop).toEqual(atHome);

    // Nothing was lost from either side.
    const messages = atHome?.events.map((event) => event.message) ?? [];
    for (let index = 0; index < 4; index += 1) {
      expect(messages).toContain(`beelink ${index}`);
      expect(messages).toContain(`laptop ${index}`);
    }
    expect([...(atHome?.plan ?? [])].sort()).toEqual(["From the beelink", "From the laptop"]);
    expect(atHome?.filesChanged).toEqual(["src/shared.ts"]);
    expect(atHome?.eventCount).toBe(2 + 8 + 2 + 2 + 2);

    // The two status changes are the only conflict, and it is shown once.
    expect(atHome?.conflicts).toHaveLength(1);
    expect(atHome?.conflicts?.[0]).toMatchObject({ part: "status" });
    expect([atHome?.conflicts?.[0]?.value, atHome?.conflicts?.[0]?.over?.value].sort()).toEqual([
      "executing",
      "failed",
    ]);
    expect(atHome?.status).toBe(atHome?.conflicts?.[0]?.value);
    for (const machine of [beelink, laptop]) {
      const note = await readFile(join(machine.vaultPath, created.obsidianPath), "utf8");
      expect(note.match(/\[!warning\] Conflict on status/g)).toHaveLength(1);
      expect(note).toContain("Write the status again to settle it.");
    }

    // Writing the status again, having seen both, settles it everywhere.
    await home.changeSets.setStatus(created.id, "executing");
    home = await publish(home, () => beelink.open("s4"));
    await exchange(beelink.sync, laptop.sync);
    await away.engine.sync();
    expect((await away.changeSets.get(created.id))?.conflicts).toBeUndefined();
    expect(await readFile(join(laptop.vaultPath, created.obsidianPath), "utf8")).not.toContain(
      "[!warning]",
    );
  });

  it("brings a machine back after 45 days away, across a snapshot and a prune", async () => {
    const { clock, machines: m } = await machines(["beelink", "laptop"]);
    const beelink = m.beelink!;
    const laptop = m.laptop!;
    const seenAtHome = new Set<string>();

    let home = beelink.open();
    await home.projects.init({ projectId: "demo" });
    const created = await home.changeSets.create({ projectId: "demo", goal: "Long absence", source: "mcp" });
    home = await publish(home, () => beelink.open("s2"));
    await exchange(beelink.sync, laptop.sync);
    let away = laptop.open();
    await away.engine.sync();

    // The laptop leaves, and writes on the road.
    await away.changeSets.setStatus(created.id, "planning");
    await away.changeSets.appendEvent(created.id, { type: "decision", message: "decided on the road" });
    away = await publish(away, () => laptop.open("s2"));

    // At home: 45 days of work by one long-lived session, with weekly
    // snapshots and pruning.
    await recordDeletions(beelink.sync, seenAtHome);
    for (let week = 0; week < 6; week += 1) {
      await home.changeSets.appendEvent(created.id, { type: "note", message: `week ${week}` });
      home = await publish(home, () => beelink.open("s2"));
      clock.advance(7.5 * DAY);
      await home.engine.compact({ retentionMs: 14 * DAY });
      await recordDeletions(beelink.sync, seenAtHome);
    }
    await home.changeSets.setStatus(created.id, "executing");
    home = await publish(home, () => beelink.open("s2"));
    expect(beelink.sync.deleted.size).toBeGreaterThan(0);

    // The laptop returns. Sync both ways, then each folds what arrived.
    await exchange(beelink.sync, laptop.sync);
    const returned = await away.engine.sync();
    expect(returned.rebased).toBe(2);
    away = await publish(away, () => laptop.open("s3"));
    await exchange(beelink.sync, laptop.sync);
    await home.engine.sync();
    await away.engine.sync();

    const atHome = await home.changeSets.get(created.id, { all: true });
    expect(await away.changeSets.get(created.id, { all: true })).toEqual(atHome);
    // Its offline writes survived, and order after everything the snapshot holds.
    const messages = atHome?.events.map((event) => event.message) ?? [];
    const lastFrozen = messages.indexOf("week 5");
    expect(messages.indexOf("Status changed to planning")).toBeGreaterThan(lastFrozen);
    expect(messages.indexOf("decided on the road")).toBeGreaterThan(
      messages.indexOf("Status changed to planning"),
    );
    // Both sides moved the status without seeing each other: one conflict.
    expect(atHome?.conflicts).toHaveLength(1);
    expect(["planning", "executing"]).toContain(atHome?.status);
    expect((await home.engine.query({ target: "sys/rebase", limit: 10 })).entries).toHaveLength(1);
    // History the beelink pruned is still readable on both.
    expect(atHome?.events[0]?.type).toBe("created");
    expect(atHome?.events.map((event) => event.message)).toContain("week 0");
  });

  it("converges whatever order files arrive in, and when they arrive twice", async () => {
    const { machines: m } = await machines(["beelink", "laptop", "tlaloc"]);
    const [beelink, laptop, tlaloc] = [m.beelink!, m.laptop!, m.tlaloc!];
    const prng = createPrng(7);

    let home = beelink.open();
    await home.projects.init({ projectId: "demo" });
    const created = await home.changeSets.create({ projectId: "demo", goal: "Out of order", source: "mcp" });
    // Many small segments: one session per write.
    for (let index = 0; index < 12; index += 1) {
      home = await publish(home, () => beelink.open(`b${index}`));
      await home.changeSets.appendEvent(created.id, { type: "note", message: `b${index}` });
    }
    home = await publish(home, () => beelink.open("done"));

    // The laptop gets everything in order, and adds its own.
    await exchange(beelink.sync, laptop.sync);
    let away = laptop.open();
    await away.engine.sync();
    await away.changeSets.setStatus(created.id, "planning");
    away = await publish(away, () => laptop.open("s2"));

    // The third machine gets the same files shuffled, a few at a time, with a
    // sync after each trickle, and some delivered again.
    const third = tlaloc.open();
    const everything = [...(await syncable(beelink.paths.log)), ...(await syncable(laptop.paths.log))];
    for (let round = 0; round < 6; round += 1) {
      const pick = (file: string) => prng.chance(0.4) || round === 5;
      await deliver(laptop.sync, tlaloc.sync, { shuffle: prng, only: pick });
      await deliver(beelink.sync, tlaloc.sync, { shuffle: prng, only: pick });
      await third.engine.sync();
    }
    // Delivered again, as a retried transfer would be.
    for (const file of everything.slice(0, 5)) {
      await deliverWhole(file.includes("laptop") ? laptop.sync : beelink.sync, tlaloc.sync, file);
    }
    await third.engine.sync();

    await exchange(beelink.sync, laptop.sync);
    await home.engine.sync();
    const expected = await home.changeSets.get(created.id, { all: true });
    expect(await third.changeSets.get(created.id, { all: true })).toEqual(expected);
    expect(await away.changeSets.get(created.id, { all: true })).toEqual(expected);
    expect(expected?.eventCount).toBe(14);
    expect(await third.engine.flags({ reason: "unknown-parent" })).toEqual([]);
  });

  it.each(["mid-line", "newline"])("picks up a partial file ending at %s", async (cut) => {
    const { machines: m } = await machines(["beelink", "laptop"]);
    const beelink = m.beelink!;
    const laptop = m.laptop!;

    let home = beelink.open();
    await home.projects.init({ projectId: "demo" });
    const created = await home.changeSets.create({ projectId: "demo", goal: "Partial", source: "mcp" });
    for (let index = 0; index < 20; index += 1) {
      await home.changeSets.appendEvent(created.id, { type: "note", message: `note ${index}` });
    }
    home = await publish(home, () => beelink.open("s2"));
    const [segment] = await syncable(beelink.paths.log);

    // Half the file is there when the laptop folds: a cut-off last line and
    // everything after it are missing.
    await deliverPartial(beelink.sync, laptop.sync, segment as string, 0.5);
    if (cut === "newline") {
      const path = join(laptop.paths.log, segment!);
      const bytes = await readFile(path);
      await writeFile(path, bytes.subarray(0, bytes.lastIndexOf(10) + 1));
    }
    const away = laptop.open();
    await away.engine.sync();
    const partial = (await away.changeSets.get(created.id))?.eventCount ?? 0;
    expect(partial).toBeGreaterThan(0);
    expect(partial).toBeLessThan(21);

    // Then the rest arrives.
    await deliverWhole(beelink.sync, laptop.sync, segment as string);
    const result = await away.engine.sync();

    expect(result.entries).toBe(22 - partial - 1);
    expect(await away.changeSets.get(created.id, { all: true })).toEqual(
      await home.changeSets.get(created.id, { all: true }),
    );
  });

  it("retries an archive whose completed filename arrived before its contents", async () => {
    const { machines: m } = await machines(["home", "away"]);
    const home = m.home!.open().engine;
    const away = m.away!.open().engine;
    const input = { target: "notes/home", kind: "note" };
    await home.emit(input);
    await home.emit(input);
    await home.compact();
    await away.emit({ target: "notes/away", kind: "note" });
    await away.compact();
    const archive = (await syncable(m.away!.paths.log)).find((file) => file.endsWith(".snap"))!;
    await deliverPartial(m.away!.sync, m.home!.sync, archive, 0.5);
    await home.sync();
    expect(await home.count({ target: "notes/home" })).toBe(2);
    await deliverWhole(m.away!.sync, m.home!.sync, archive);
    await home.sync();
    expect(await home.count({ target: "notes/away" })).toBe(1);
  });

  it.each([0, 10])("preserves the unpublished tail when a copy stops %i bytes past a newline", async (extra) => {
    const { machines: m, clock } = await machines(["home", "away"]);
    const home = m.home!;
    const away = m.away!;
    const writer = home.open().engine;
    const input = { target: "notes/a", kind: "note" };
    await writer.emit(input);
    await writer.emit(input);
    await writer.close();
    await writer.emit(input);
    await writer.close();
    await deliver(home.sync, away.sync);
    const [first] = (await syncable(home.paths.log)).sort();
    const path = join(away.paths.log, first!);
    const full = await readFile(path);
    await writeFile(path, full.subarray(0, full.indexOf(10) + 1 + extra));

    clock.advance(60 * DAY);
    const reader = away.open().engine;
    expect((await reader.compact({ retentionMs: DAY })).prunedSegments).toBe(0);
    expect(await readFile(path)).toEqual(full.subarray(0, full.indexOf(10) + 1 + extra));
  });

  it("recovers when a prune's deletions arrive before the snapshot that explains them", async () => {
    const { clock, machines: m } = await machines(["beelink", "laptop"]);
    const beelink = m.beelink!;
    const laptop = m.laptop!;
    const seenAtHome = new Set<string>();

    let home = beelink.open();
    await home.projects.init({ projectId: "demo" });
    const created = await home.changeSets.create({ projectId: "demo", goal: "Delete first", source: "mcp" });
    // One session, publishing after each write, so its segments pile up.
    for (let index = 0; index < 6; index += 1) {
      home = await publish(home, () => beelink.open());
      await home.changeSets.appendEvent(created.id, { type: "note", message: `note ${index}` });
    }
    home = await publish(home, () => beelink.open());
    await exchange(beelink.sync, laptop.sync);
    let away = laptop.open();
    await away.engine.sync();
    const before = await away.changeSets.get(created.id, { all: true });
    await recordDeletions(beelink.sync, seenAtHome);

    clock.advance(60 * DAY);
    await home.engine.compact({ retentionMs: DAY });
    await recordDeletions(beelink.sync, seenAtHome);
    expect(beelink.sync.deleted.size).toBeGreaterThan(0);

    // The deletions reach the laptop. The snapshot does not, yet.
    await deliver(beelink.sync, laptop.sync, { only: (file) => !file.endsWith(".snap") });
    await away.engine.sync();
    // Its index is untouched, so it still answers as before.
    expect(await away.changeSets.get(created.id, { all: true })).toEqual(before);

    // Even if the index is lost in that window, it does not crash. It folds
    // what it has, and is whole again once the snapshot arrives.
    await away.engine.close();
    for (const suffix of ["", "-wal", "-shm"]) {
      await rm(`${laptop.paths.index}${suffix}`, { force: true });
    }
    away = laptop.open("s2");
    const during = await away.changeSets.get(created.id, { all: true });
    expect((during?.eventCount ?? 0)).toBeLessThan(before?.eventCount ?? 0);

    await deliver(beelink.sync, laptop.sync);
    await away.engine.sync();
    expect(await away.changeSets.get(created.id, { all: true })).toEqual(before);
    expect((await away.engine.status()).snapshot).not.toBeNull();
  });
});

describe("Syncer", () => {
  it("folds in what arrives while a process stays running", async () => {
    const { machines: m } = await machines(["beelink", "laptop"]);
    const beelink = m.beelink!;
    const laptop = m.laptop!;
    let home = beelink.open();
    await home.projects.init({ projectId: "demo" });
    const created = await home.changeSets.create({ projectId: "demo", goal: "Live", source: "mcp" });
    home = await publish(home, () => beelink.open("s2"));
    await exchange(beelink.sync, laptop.sync);

    const away = laptop.open();
    const results: number[] = [];
    const syncer = new Syncer(away.engine, {
      intervalMs: 20,
      watchDir: laptop.paths.log,
      settleMs: 5,
      idleCloseMs: 0,
      onSync: (result) => results.push(result.entries),
    });
    syncer.start();
    await syncer.pass();
    expect((await away.changeSets.get(created.id))?.eventCount).toBe(1);

    await home.changeSets.appendEvent(created.id, { type: "note", message: "arrives later" });
    home = await publish(home, () => beelink.open("s3"));
    await deliver(beelink.sync, laptop.sync);

    await expect
      .poll(async () => (await away.changeSets.get(created.id))?.eventCount, { timeout: 3000 })
      .toBe(2);
    await expect(readFile(join(laptop.vaultPath, created.obsidianPath), "utf8")).resolves.toContain(
      "arrives later",
    );
    await syncer.stop();
    // The first pass built the index from scratch; the later one saw one entry arrive.
    expect(results).toContain(1);
  });

  it("closes a segment a dead process left open, so its entries can travel", async () => {
    const { machines: m } = await machines(["beelink"]);
    const beelink = m.beelink!;
    const crashed = beelink.open("crashed");
    await crashed.projects.init({ projectId: "demo" });
    // No close: the process is gone and its segment is still open.
    expect(await syncable(beelink.paths.log)).toEqual([]);

    const daemon = beelink.open("daemon");
    const syncer = new Syncer(daemon.engine, { intervalMs: 1000, idleCloseMs: 1 });
    await new Promise((resolve) => setTimeout(resolve, 20));
    await syncer.pass();

    expect(await syncable(beelink.paths.log)).toHaveLength(1);
    await syncer.stop();
  });

  it("reports an error and keeps going", async () => {
    const { machines: m } = await machines(["beelink"]);
    const session = m.beelink!.open();
    const errors: unknown[] = [];
    const syncer = new Syncer(session.engine, { idleCloseMs: 0, onError: (error) => errors.push(error) });
    const original = session.engine.sync.bind(session.engine);
    let calls = 0;
    session.engine.sync = async () => {
      calls += 1;
      if (calls === 1) {
        throw new Error("disk went away");
      }

      return original();
    };

    await syncer.pass();
    await syncer.pass();

    expect(errors).toHaveLength(1);
    expect(calls).toBe(2);
    await syncer.stop();
  });
});

import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { ledgerTarget } from "../../src/consumers/ledger/ledgerTypes.js";
import { FsSegmentStore } from "../../src/engine/segments/fsSegmentStore.js";
import { Projection } from "../../src/engine/projection/projection.js";
import { deriveEntryId } from "../../src/engine/entry.js";
import type { EngineChange } from "../../src/engine/engine.js";
import { createLogFixture } from "../helpers/logFixture.js";

type Fixture = Awaited<ReturnType<typeof createLogFixture>>;
const fixtures: Fixture[] = [];

afterEach(async () => {
  await Promise.all(fixtures.map((fixture) => fixture.cleanup()));
  fixtures.length = 0;
});

async function fixture(): Promise<Fixture> {
  const created = await createLogFixture();
  fixtures.push(created);

  return created;
}

const CS = "cs_20260201_abc123";
const EVENTS = ledgerTarget(CS, "events");
const STATUS = ledgerTarget(CS, "status");

describe("Engine.emit", () => {
  it("touches nothing on disk until the first call that needs it", async () => {
    const { stateDir, engine } = await fixture();

    await expect(stat(stateDir)).rejects.toMatchObject({ code: "ENOENT" });
    await engine.doc("anything");
    await expect(readdir(stateDir)).resolves.toContain("index.sqlite");
  });

  it("rejects unreadable entries before they consume a sequence number", async () => {
    const { engine } = await fixture();
    for (const fields of [{ idemKey: "" }, { cause: { branch: [] as unknown as string } }]) {
      await expect(engine.emit({ kind: "note", target: EVENTS, ...fields })).rejects.toThrow();
    }
    const next = await engine.emit({ kind: "note", target: EVENTS });
    expect(next.entry.seq).toBe(1);
    await engine.rebuild();
    expect(await engine.count()).toBe(1);
  });

  it("assigns writer, seq, clock, base and parents", async () => {
    const { engine } = await fixture();

    const first = await engine.emit({ target: EVENTS, kind: "note", body: { text: "one" } });
    const second = await engine.emit({ target: EVENTS, kind: "note", body: { text: "two" } });
    const other = await engine.emit({ target: STATUS, kind: "status_changed", body: { status: "planning" } });

    expect(first.entry).toMatchObject({
      writer: "test:s1@alpha",
      seq: 1,
      clock: 1,
      base: null,
      parents: [],
      tier: "durable",
      private: false,
    });
    expect(second.entry).toMatchObject({ seq: 2, clock: 2, base: first.entry.id, parents: [first.entry.id] });
    // A new target has no parents, and still lands above everything folded.
    expect(other.entry).toMatchObject({ seq: 3, clock: 3, base: null, parents: [] });
    expect(first.duplicate).toBe(false);
  });

  it("is a no-op when the same writer replays an idempotency key", async () => {
    const { engine } = await fixture();

    const first = await engine.emit({ target: EVENTS, kind: "note", idemKey: "tool-call-7", body: { text: "once" } });
    const replay = await engine.emit({ target: EVENTS, kind: "note", idemKey: "tool-call-7", body: { text: "again" } });
    const next = await engine.emit({ target: EVENTS, kind: "note", body: { text: "new" } });

    expect(first.entry.id).toBe(deriveEntryId("test:s1@alpha", "tool-call-7"));
    expect(replay).toMatchObject({ duplicate: true, entry: { id: first.entry.id, body: { text: "once" } } });
    expect(next.entry.seq).toBe(2);
    expect(await engine.count()).toBe(2);
  });

  it("returns what the rules flagged, and never refuses", async () => {
    const { engine } = await fixture();
    await engine.emit({ target: ledgerTarget(CS, "meta"), kind: "created", body: { projectId: "demo" } });

    const jump = await engine.emit({ target: STATUS, kind: "status_changed", body: { status: "executing" } });
    const odd = await engine.emit({ target: "nowhere/at/all", kind: "whatever" });

    expect(jump.flags).toEqual([
      { entryId: jump.entry.id, reason: "off-lifecycle", detail: { from: "created", to: "executing" } },
    ]);
    expect(odd.flags.map((flag) => flag.reason)).toEqual(["unknown-prefix"]);
    expect(await engine.count()).toBe(3);
  });

  it("reports a conflict when the caller's base is no longer the head", async () => {
    const { engine } = await fixture();
    await engine.emit({ target: ledgerTarget(CS, "meta"), kind: "created", body: { projectId: "demo" } });
    const first = await engine.emit({ target: STATUS, kind: "status_changed", body: { status: "planning" } });
    const stale = await engine.emit({
      target: STATUS,
      kind: "status_changed",
      base: null,
      body: { status: "failed" },
    });

    expect(stale.conflict).toEqual({
      entryId: stale.entry.id,
      target: STATUS,
      expectedBase: null,
      actualHead: first.entry.id,
      resolvedBy: null,
    });
    expect(first.conflict).toBeNull();
    expect(await engine.conflicts({ openOnly: true })).toHaveLength(1);
  });

  it("merges a given cause over the captured one, and honours tier and private", async () => {
    const { engine } = await fixture();

    const { entry } = await engine.emit({
      target: EVENTS,
      kind: "note",
      tier: "session",
      private: true,
      cause: { actionTs: "2025-12-25T00:00:00.000Z", branch: "feature-x" },
    });

    expect(entry).toMatchObject({
      tier: "session",
      private: true,
      cause: { actionTs: "2025-12-25T00:00:00.000Z", branch: "feature-x" },
    });
  });

  it("keeps every entry when emits race within one process", async () => {
    const { engine } = await fixture();

    const results = await Promise.all(
      Array.from({ length: 30 }, (_, index) =>
        engine.emit({ target: EVENTS, kind: "note", body: { text: `n${index}` } }),
      ),
    );

    expect(results.map((result) => result.entry.seq)).toEqual(
      Array.from({ length: 30 }, (_, index) => index + 1),
    );
    expect(results.map((result) => result.entry.clock)).toEqual(
      Array.from({ length: 30 }, (_, index) => index + 1),
    );
    expect(await engine.conflicts()).toEqual([]);
  });

  it("rejects a queued operation from its listener without blocking the engine", async () => {
    const { engine } = await fixture();
    const stop = engine.onChange(async () => {
      stop();
      expect(await engine.count()).toBe(1);
      await Promise.race([
        engine.sync(),
        new Promise((_, reject) => setTimeout(() => reject(new Error("deadlock")), 250)),
      ]);
    });
    await expect(engine.emit({ target: EVENTS, kind: "note" })).rejects.toThrow(/listener/);
    await engine.emit({ target: EVENTS, kind: "note" });
    expect(await engine.count()).toBe(2);
  });

  it("tells listeners what changed, and rethrows their failure after the write", async () => {
    const { engine } = await fixture();
    const changes: EngineChange[] = [];
    const stop = engine.onChange((change) => {
      changes.push(change);
    });
    await engine.emit({ target: ledgerTarget(CS, "meta"), kind: "created", body: { projectId: "demo" } });

    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({ source: "emit", docs: [`ledger/${CS}`] });
    expect(changes[0]?.entries).toHaveLength(1);

    stop();
    engine.onChange(() => {
      throw new Error("note could not be written");
    });
    await expect(engine.emit({ target: EVENTS, kind: "note" })).rejects.toThrow(
      "note could not be written",
    );
    // The entry is in the log all the same.
    expect(await engine.count()).toBe(2);
    expect(changes).toHaveLength(1);
  });
});

describe("Engine across processes", () => {
  it("closes SQLite when closing the writer segment fails", async () => {
    const { engine } = await fixture();
    await engine.count();
    const closeIndex = vi.spyOn(Projection.prototype, "close");
    const closeStore = vi.spyOn(FsSegmentStore.prototype, "close")
      .mockRejectedValueOnce(new Error("segment rename failed"));
    try {
      await expect(engine.close()).rejects.toThrow("segment rename failed");
      expect(closeIndex).toHaveBeenCalledOnce();
      expect(await engine.count()).toBe(0);
    } finally {
      closeStore.mockRestore();
      closeIndex.mockRestore();
    }
  });

  it("leaves a closed segment behind and a private state directory", async () => {
    const { engine, paths, stateDir } = await fixture();
    await engine.emit({ target: EVENTS, kind: "note" });
    const writerDir = join(paths.log, "test~s1@alpha");

    expect(await readdir(writerDir)).toEqual(["00000001.ndjson.open"]);
    await engine.close();
    expect(await readdir(writerDir)).toEqual(["00000001.ndjson"]);
    expect((await stat(stateDir)).mode & 0o777).toBe(0o700);
    expect((await stat(paths.index)).mode & 0o777).toBe(0o600);
  });

  it("sees what another session wrote, and orders its own writes after it", async () => {
    const { engine, open } = await fixture();
    const other = open({ session: "s2" });

    const mine = await engine.emit({ target: EVENTS, kind: "note", body: { text: "mine" } });
    const theirs = await other.engine.emit({ target: EVENTS, kind: "note", body: { text: "theirs" } });

    expect(theirs.entry).toMatchObject({
      writer: "test:s2@alpha",
      seq: 1,
      clock: 2,
      base: mine.entry.id,
    });
    expect((await engine.query({ target: EVENTS, limit: 10 })).entries.map((item) => item.entry.body.text)).toEqual([
      "mine",
      "theirs",
    ]);
  });

  it("preserves another connection's committed write during an index rebuild", async () => {
    const { engine, open } = await fixture();
    await engine.emit({ target: EVENTS, kind: "note" });
    const other = open({ session: "s2" }).engine;
    await other.sync();
    const read = FsSegmentStore.prototype.read;
    const intercept = vi.spyOn(FsSegmentStore.prototype, "read").mockImplementationOnce(async function (
      this: FsSegmentStore, ref, offset,
    ) {
      const result = await read.call(this, ref, offset);
      await other.emit({ target: EVENTS, kind: "note" });
      return result;
    });
    try {
      await engine.rebuild();
      expect(await other.count({ target: EVENTS })).toBe(2);
    } finally {
      intercept.mockRestore();
    }
  });

  it("shares one writer between processes of the same session", async () => {
    const { engine, open } = await fixture();
    const sibling = open();

    const results = [];
    for (let index = 0; index < 6; index += 1) {
      results.push(
        await (index % 2 === 0 ? engine : sibling.engine).emit({
          target: EVENTS,
          kind: "note",
          idemKey: `k${index}`,
        }),
      );
    }
    const replay = await sibling.engine.emit({ target: EVENTS, kind: "note", idemKey: "k0" });

    expect(results.map((result) => result.entry.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(replay).toMatchObject({ duplicate: true, entry: { seq: 1 } });
  });

  it("polls exactly the new arrival when another process refolds earlier history", async () => {
    const { engine, open } = await fixture();
    await engine.emit({ target: EVENTS, kind: "note" });
    const watcher = open({ session: "watcher" }).engine;
    await watcher.poll();
    const heard: string[] = [];
    watcher.onChange(({ entries }) => { heard.push(...entries.map((entry) => entry.id)); });

    const remote = open({ host: "beta", session: "a" }, "remote").engine;
    const arrival = await remote.emit({ target: EVENTS, kind: "note" });
    await remote.close();
    expect((await engine.sync()).refolded).toBe(true);
    await watcher.poll();
    await watcher.poll();
    expect(heard).toEqual([arrival.entry.id]);
  });

  it("catches up with segments that arrived from another machine", async () => {
    const { engine, open } = await fixture();
    await engine.emit({ target: EVENTS, kind: "note", body: { text: "local" } });

    // Another machine's engine writing into the same log directory stands in
    // for its segments arriving by file sync. It has its own index.
    const remote = open({ host: "beta", session: "r1" }, "beta-state");
    await remote.engine.emit({ target: EVENTS, kind: "note", body: { text: "remote" } });
    await remote.engine.close();

    const result = await engine.sync();

    // The other machine could not see this one's open segment, so the two
    // writes are concurrent: same clock, ordered by writer. The remote entry
    // lands below what was already folded here, which takes a refold.
    expect(result).toEqual({ entries: 1, refolded: true, damaged: 0, rebased: 0 });
    expect(
      (await engine.query({ target: EVENTS, limit: 10 })).entries.map((item) => [
        item.entry.writer,
        item.entry.clock,
      ]),
    ).toEqual([
      ["test:r1@beta", 1],
      ["test:s1@alpha", 1],
    ]);
    expect(await engine.sync()).toEqual({ entries: 0, refolded: false, damaged: 0, rebased: 0 });
  });

  it("rebuilds an identical index after the index file is deleted", async () => {
    const { engine, changeSets, projects, paths, open } = await fixture();
    await projects.init({ projectId: "demo" });
    const created = await changeSets.create({ projectId: "demo", goal: "Ship it", source: "cli" });
    await changeSets.setStatus(created.id, "executing");
    await changeSets.appendEvent(created.id, { type: "postmortem", message: "Unknown kind" });
    await changeSets.addValidation(created.id, { kind: "test", verdict: "passed", summary: "ok" });
    const before = {
      changeSet: await changeSets.get(created.id, { all: true }),
      flags: await engine.flags(),
      counters: await engine.counters(),
    };
    await engine.close();

    for (const suffix of ["", "-wal", "-shm"]) {
      await rm(`${paths.index}${suffix}`, { force: true });
    }
    const reopened = open();

    expect({
      changeSet: await reopened.changeSets.get(created.id, { all: true }),
      flags: await reopened.engine.flags(),
      counters: { ...(await reopened.engine.counters()), refolds: before.counters.refolds },
    }).toEqual(before);
  });

  it("waits for the first explicit rebuild before serving concurrent reads", async () => {
    const { engine, open } = await fixture();
    const remote = open({ host: "beta" }, "remote").engine;
    await remote.emit({ target: EVENTS, kind: "note" });
    await remote.close();

    let count: Promise<number> | undefined;
    const read = FsSegmentStore.prototype.read;
    const spy = vi.spyOn(FsSegmentStore.prototype, "read").mockImplementationOnce(function (this: FsSegmentStore, ...args) {
      count = engine.count();
      return read.apply(this, args);
    });
    try {
      await engine.rebuild();
      expect(await count).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it("rebuilds a batch above the JavaScript argument limit", async () => {
    const { engine } = await fixture();
    const { entry } = await engine.emit({ target: EVENTS, kind: "note" });
    // Repeated deliveries exercise the size of the read while keeping the index small.
    const read = vi.spyOn(FsSegmentStore.prototype, "read").mockResolvedValueOnce({
      entries: Array(160_000).fill(entry), nextOffset: 1, damaged: 0,
    });
    try {
      await engine.rebuild();
      expect(await engine.count()).toBe(1);
    } finally {
      read.mockRestore();
    }
  });

  it("rebuilds on demand", async () => {
    const { engine } = await fixture();
    await engine.emit({ target: EVENTS, kind: "note" });
    const before = (await engine.counters()).refolds ?? 0;

    await engine.rebuild();

    expect((await engine.counters()).refolds).toBe(before + 1);
    expect(await engine.count()).toBe(1);
  });
});

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { stringify } from "yaml";

import { Engine } from "../../src/engine/engine.js";
import { type Engzero, type SubscriptionEvent, openEngzero } from "../../src/sdk/index.js";
import { ConfigError, RuntimeError } from "../../src/util/errors.js";

const tempDirs: string[] = [];
const handles: Engzero[] = [];

afterEach(async () => {
  await Promise.all(handles.map((handle) => handle.close().catch(() => undefined)));
  handles.length = 0;
  await Promise.all(tempDirs.map((path) => rm(path, { recursive: true, force: true })));
  tempDirs.length = 0;
});

async function fixture(stateType: "log" | "json" = "log") {
  const rootPath = await mkdtemp(join(tmpdir(), "engzero-sdk-"));
  tempDirs.push(rootPath);
  const configPath = join(rootPath, "config.yaml");
  await writeFile(
    configPath,
    stringify({
      state: {
        type: stateType,
        path: stateType === "log" ? join(rootPath, "state") : join(rootPath, "state.json"),
      },
      vaults: [
        {
          id: "agent",
          label: "Agent Vault",
          root_path: join(rootPath, "vault"),
          capabilities: ["read", "write", "append"],
        },
      ],
    }),
  );
  const open = async (session = "s1", client = "claude") => {
    const handle = await openEngzero({
      configPath,
      client,
      session,
      host: "alpha",
      env: {},
      pollMs: 20,
    });
    handles.push(handle);

    return handle;
  };

  return { rootPath, configPath, open, ez: await open() };
}

async function changeSet(ez: Engzero) {
  await ez.projects.init({ projectId: "demo" });

  return ez.changeSets.create({ projectId: "demo", goal: "Use the SDK", source: "mcp" });
}

describe("openEngzero", () => {
  it("writes as the session it was opened with", async () => {
    const { ez } = await fixture();

    expect(ez.writer).toBe("claude:s1@alpha");
  });

  it("emits, queries, reads and pages history", async () => {
    const { ez } = await fixture();
    const created = await changeSet(ez);
    const target = `ledger/${created.id}/status`;

    const planning = await ez.emit({ target, kind: "status_changed", body: { status: "planning" } });
    const executing = await ez.emit({ target, kind: "status_changed", body: { status: "executing" } });

    expect(planning.flags).toEqual([]);
    expect(await ez.read(target)).toMatchObject({
      head: { entryId: executing.entry.id },
      state: { id: created.id, status: "executing" },
    });
    // A record's own key reads its state without a head.
    expect(await ez.read(`ledger/${created.id}`)).toMatchObject({
      head: null,
      state: { status: "executing" },
    });
    expect(await ez.read("ledger/nothing/status")).toEqual({ head: null, state: undefined });

    const history = await ez.history(target, { limit: 1 });
    expect(history.entries.map((item) => item.entry.id)).toEqual([executing.entry.id]);
    const older = await ez.history(target, { limit: 1, cursor: history.cursor ?? undefined });
    expect(older.entries.map((item) => item.entry.id)).toEqual([planning.entry.id]);

    const page = await ez.query({ scope: `ledger/${created.id}`, kinds: ["status_changed"], limit: 10 });
    expect(page.entries).toHaveLength(2);
    expect((await ez.entry(planning.entry.id))?.entry.body).toEqual({ status: "planning" });
  });

  it("writes nothing twice when a session replays five writes", async () => {
    const { ez, open } = await fixture();
    const created = await changeSet(ez);
    const writes = Array.from({ length: 5 }, (_, index) => ({
      message: `step ${index}`,
      idemKey: `tool-call-${index}`,
    }));
    const replay = async (handle: Engzero) => {
      for (const write of writes) {
        await handle.changeSets.appendEvent(
          created.id,
          { type: "note", message: write.message },
          { idemKey: write.idemKey },
        );
      }
    };

    await replay(ez);
    const before = (await ez.changeSets.get(created.id))?.eventCount;
    // The same session again: in this process, and resumed in a new one.
    await replay(ez);
    await ez.close();
    const resumed = await open("s1");
    await replay(resumed);

    expect((await resumed.changeSets.get(created.id))?.eventCount).toBe(before);

    // Another session making the same calls is another actor. Its writes count.
    const other = await open("s2");
    await replay(other);
    expect((await other.changeSets.get(created.id))?.eventCount).toBe((before as number) + 5);
  });

  it("reverts a status change, and reports a conflict when the head has moved", async () => {
    const { ez } = await fixture();
    const created = await changeSet(ez);
    const target = `ledger/${created.id}/status`;
    await ez.changeSets.setStatus(created.id, "planning");
    await ez.changeSets.setStatus(created.id, "executing");
    const head = (await ez.read(target)).head?.entryId as string;

    const reverted = await ez.revert(head);
    expect(reverted.entry).toMatchObject({
      kind: "revert",
      base: head,
      body: { status: "planning", reverts: head },
    });
    expect(reverted.conflict).toBeNull();
    expect((await ez.changeSets.get(created.id))?.status).toBe("planning");

    // Reverting an entry that is no longer the head still applies, and says so.
    const stale = await ez.revert(head);
    expect(stale.conflict).toMatchObject({ expectedBase: head, actualHead: reverted.entry.id });
  });

  it("reopens a change set when its close is reverted", async () => {
    const { ez } = await fixture();
    const created = await changeSet(ez);
    await ez.changeSets.setStatus(created.id, "planning");
    const closed = await ez.changeSets.close(created.id, "Closed too early");
    const closeEntry = (await ez.read(`ledger/${created.id}/status`)).head?.entryId as string;
    expect(closed.status).toBe("closed");

    await ez.revert(closeEntry);
    const reopened = await ez.changeSets.get(created.id);

    expect(reopened).toMatchObject({ status: "planning" });
    expect(reopened?.closedAt).toBeUndefined();
    expect(reopened?.reviewSummary).toBeUndefined();
    expect(reopened?.events.at(-1)).toMatchObject({ type: "revert", message: "Reverted to planning" });
    expect(reopened?.events.at(-1)?.flags).toBeUndefined();
  });

  it("reverts plan items and files, and records the reversal of an event", async () => {
    const { ez } = await fixture();
    const created = await changeSet(ez);
    await ez.changeSets.addPlanItem(created.id, "Keep");
    await ez.changeSets.addPlanItem(created.id, "Drop");
    await ez.changeSets.addFileChanged(created.id, "src/a.ts");
    await ez.changeSets.appendEvent(created.id, { type: "note", message: "Wrong note" });
    const idOf = async (leaf: string) =>
      (await ez.read(`ledger/${created.id}/${leaf}`)).head?.entryId as string;

    await ez.revert(await idOf("plan"));
    await ez.revert(await idOf("files"));
    const note = await idOf("events");
    await ez.revert(note);
    const after = await ez.changeSets.get(created.id);

    expect(after).toMatchObject({ plan: ["Keep"], filesChanged: [] });
    expect(after?.events.at(-1)).toMatchObject({ type: "revert", message: `Reverted note ${note}` });
    // Both the original and its reversal stay in the timeline.
    expect(after?.events.map((event) => event.message)).toContain("Wrong note");
  });

  it("refuses to revert meta or an entry that does not exist", async () => {
    const { ez } = await fixture();
    const created = await changeSet(ez);
    const meta = (await ez.read(`ledger/${created.id}/meta`)).head?.entryId as string;

    await expect(ez.revert(meta)).rejects.toThrow(RuntimeError);
    await expect(ez.revert("0".repeat(20))).rejects.toThrow("Entry not found");
  });

  it("waits for async subscribers and reports their failures", async () => {
    const { ez } = await fixture();
    const stop = ez.subscribe({ prefix: "notes/" }, async () => {
      throw new Error("subscriber failed");
    });
    try {
      await expect(ez.emit({ target: "notes/a", kind: "note" })).rejects.toThrow("subscriber failed");
      expect((await ez.history("notes/a")).entries).toHaveLength(1);
    } finally {
      stop();
    }
  });

  it("drains an unsubscribed polling pass before closing its engine", async () => {
    const { ez } = await fixture();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const sync = vi.spyOn(Engine.prototype, "sync").mockImplementationOnce(async () => {
      await blocked;
      return { entries: 0, damaged: 0, rebased: 0, refolded: false };
    });
    const close = vi.spyOn(Engine.prototype, "close");
    const stop = ez.subscribe({}, () => {});
    try {
      await vi.waitFor(() => expect(sync).toHaveBeenCalled());
      stop();
      const closing = ez.close();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(close).not.toHaveBeenCalled();
      release();
      await closing;
      expect(close).toHaveBeenCalledOnce();
    } finally {
      release();
      sync.mockRestore();
      close.mockRestore();
    }
  });

  it("keeps an explicit watcher alive until stopped", async () => {
    const { ez } = await fixture();
    const schedule = vi.spyOn(globalThis, "setInterval");
    const stop = ez.watch();
    try {
      const timer = schedule.mock.results.at(-1)?.value;
      expect(timer.hasRef()).toBe(true);
    } finally {
      await stop();
      schedule.mockRestore();
    }
  });

  it("notifies subscribers of its own writes under the prefix only", async () => {
    const { ez } = await fixture();
    const created = await changeSet(ez);
    const seen: SubscriptionEvent[] = [];
    const stop = ez.subscribe({ prefix: `ledger/${created.id}/` }, (event) => seen.push(event));

    await ez.changeSets.appendEvent(created.id, { type: "note", message: "heard" });
    await ez.emit({ target: "elsewhere/x", kind: "note" });
    stop();
    await ez.changeSets.appendEvent(created.id, { type: "note", message: "not heard" });

    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ source: "emit", entries: [{ body: { text: "heard" } }] });
  });

  it("notifies subscribers of writes made by another process", async () => {
    const { ez, open } = await fixture();
    const created = await changeSet(ez);
    const seen: SubscriptionEvent[] = [];
    ez.subscribe({ prefix: "ledger/" }, (event) => seen.push(event));

    const other = await open("s2", "codex");
    await other.changeSets.appendEvent(created.id, { type: "note", message: "from elsewhere" });

    await expect
      .poll(() => seen.flatMap((event) => event.entries.map((entry) => entry.body.text)), {
        timeout: 2000,
      })
      .toContain("from elsewhere");
    expect(seen.find((event) => event.source === "poll")?.entries[0]?.writer).toBe("codex:s2@alpha");
    // Its own writes are not announced a second time by the poll.
    await ez.changeSets.appendEvent(created.id, { type: "note", message: "mine" });
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(
      seen.flatMap((event) => event.entries).filter((entry) => entry.body.text === "mine"),
    ).toHaveLength(1);
  });

  it("works over a state.json store for change sets, and says what needs the log", async () => {
    const { ez } = await fixture("json");
    const created = await changeSet(ez);

    expect(created.status).toBe("created");
    expect(() => ez.writer).toThrow(ConfigError);
    expect(() => ez.emit({ target: "x/y", kind: "note" })).toThrow("needs the event log");
  });
});

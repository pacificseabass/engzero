import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { renderChangeSetNote } from "../../../src/changeSets/changeSetRenderer.js";
import {
  ChangeSetNotFoundError,
  ProjectNotFoundError,
  VaultPermissionError,
} from "../../../src/util/errors.js";
import type { VaultCapability } from "../../../src/vaults/vaultTypes.js";
import { createLogFixture } from "../../helpers/logFixture.js";

type Fixture = Awaited<ReturnType<typeof createLogFixture>>;
const fixtures: Fixture[] = [];

afterEach(async () => {
  await Promise.all(fixtures.map((fixture) => fixture.cleanup()));
  fixtures.length = 0;
});

async function createFixture(capabilities?: VaultCapability[]): Promise<Fixture> {
  // The project is registered through a vault that can be written, so that a
  // read-only vault only affects the change-set note under test.
  const fixture = await createLogFixture({ capabilities });
  fixtures.push(fixture);
  await fixture.engine.emit({
    target: "project/agent-runtime",
    kind: "project_registered",
    body: {
      manifest: {
        projectId: "agent-runtime",
        name: "agent-runtime",
        memoryNamespace: "agent-runtime",
        vaultNamespace: "agent",
        repos: [],
        riskProfile: "medium",
        deploymentTargets: [],
        toolsAllowed: [],
      },
    },
  }).catch(() => undefined);

  return fixture;
}

describe("ChangeSetService.create (event log)", () => {
  it("returns the original change set on a create retry", async () => {
    const { changeSets } = await createFixture();
    const input = { projectId: "agent-runtime", goal: "Retry me", source: "cli" };
    const first = await changeSets.create(input, { idemKey: "create-1" });
    expect(await changeSets.create(input, { idemKey: "create-1" })).toEqual(first);
    expect(await changeSets.list()).toHaveLength(1);
  });

  it("creates a change set and writes its vault note", async () => {
    const { vault, changeSets: service } = await createFixture();

    const changeSet = await service.create({
      projectId: "agent-runtime",
      goal: "Bootstrap memory ledger",
      source: "cli",
    });

    expect(changeSet.id).toMatch(/^cs_\d{8}_[a-z0-9]{6}$/);
    expect(changeSet).toMatchObject({
      title: "Bootstrap memory ledger",
      status: "created",
      riskLevel: "medium",
      source: "cli",
      plan: [],
      filesChanged: [],
      testsRun: [],
      links: {},
      eventCount: 1,
      eventsCursor: null,
    });
    expect(changeSet.events).toHaveLength(1);
    expect(changeSet.events[0]).toMatchObject({
      type: "created",
      message: "Change set created: Bootstrap memory ledger",
      writer: "test:s1@alpha",
    });
    expect(changeSet.createdAt).toBe(changeSet.events[0]?.timestamp);
    expect(changeSet.obsidianPath).toMatch(
      /^02-Change-Sets\/\d{4}-\d{2}\/cs_\d{8}_[a-z0-9]{6} - bootstrap-memory-ledger\.md$/,
    );

    await expect(service.get(changeSet.id)).resolves.toEqual(changeSet);
    const contents = await readFile(join(vault.rootPath, changeSet.obsidianPath), "utf8");
    expect(contents).toBe(renderChangeSetNote(changeSet).contents);
  });

  it("classifies risk from the goal when not provided", async () => {
    const { changeSets: service } = await createFixture();

    const changeSet = await service.create({
      projectId: "agent-runtime",
      goal: "Run the database migration",
      source: "cli",
    });

    expect(changeSet.riskLevel).toBe("high");
  });

  it("respects an explicit risk level, title and links", async () => {
    const { changeSets: service } = await createFixture();

    const changeSet = await service.create({
      projectId: "agent-runtime",
      goal: "Run the database migration",
      title: "Migration prep",
      source: "manual",
      riskLevel: "low",
      links: { branch: "feature-x", pr: "8912" },
    });

    expect(changeSet).toMatchObject({
      riskLevel: "low",
      title: "Migration prep",
      links: { branch: "feature-x", pr: "8912" },
    });
  });

  it("rejects unknown projects", async () => {
    const { changeSets: service } = await createFixture();

    await expect(
      service.create({ projectId: "missing", goal: "Anything", source: "cli" }),
    ).rejects.toThrow(ProjectNotFoundError);
  });

  it("fails on a vault without write capability, with the change set already recorded", async () => {
    const { changeSets: service } = await createFixture(["read"]);

    await expect(
      service.create({
        projectId: "agent-runtime",
        goal: "Bootstrap memory ledger",
        source: "cli",
      }),
    ).rejects.toThrow(VaultPermissionError);

    // Same contract as project registration: the entry is in the log, the
    // note is not in the vault.
    await expect(service.list()).resolves.toHaveLength(1);
  });

  it("is a no-op when the same create is retried with its idempotency key", async () => {
    const { changeSets: service, engine } = await createFixture();
    const input = { projectId: "agent-runtime", goal: "Retry me", source: "mcp" };

    await service.create(input, { idemKey: "create-1" });
    const before = await engine.count();
    await service.appendEvent((await service.list())[0]?.id as string, { type: "note", message: "once" }, { idemKey: "note-1" });
    await service.appendEvent((await service.list())[0]?.id as string, { type: "note", message: "once" }, { idemKey: "note-1" });

    expect(await engine.count()).toBe(before + 1);
  });
});

describe("ChangeSetService mutations (event log)", () => {
  async function created() {
    const fixture = await createFixture();
    const changeSet = await fixture.changeSets.create({
      projectId: "agent-runtime",
      goal: "Bootstrap memory ledger",
      source: "cli",
    });

    return { ...fixture, service: fixture.changeSets, changeSet };
  }

  it("appends events and keeps the vault note in sync", async () => {
    const { vault, service, changeSet } = await created();

    const updated = await service.appendEvent(changeSet.id, {
      type: "note",
      message: "Created initial schema",
      data: { tables: 3 },
    });

    expect(updated.events).toHaveLength(2);
    expect(updated.events[1]).toMatchObject({
      type: "note",
      message: "Created initial schema",
      data: { tables: 3 },
    });
    expect(updated.updatedAt > changeSet.updatedAt).toBe(true);

    const contents = await readFile(join(vault.rootPath, updated.obsidianPath), "utf8");
    expect(contents).toContain("Created initial schema");
  });

  it("accepts an event kind it has never heard of and flags it", async () => {
    const { service, changeSet } = await created();

    const updated = await service.appendEvent(changeSet.id, {
      type: "postmortem",
      message: "What went wrong",
    });

    expect(updated.events.at(-1)).toMatchObject({ type: "postmortem", flags: ["unknown-kind"] });
  });

  it("changes status through the lifecycle and records the transition", async () => {
    const { service, changeSet } = await created();

    const updated = await service.setStatus(changeSet.id, "planning");

    expect(updated.status).toBe("planning");
    expect(updated.events.at(-1)).toMatchObject({
      type: "status_changed",
      message: "Status changed to planning",
      data: { status: "planning" },
    });
    expect(updated.events.at(-1)?.flags).toBeUndefined();
  });

  it("records and flags a transition outside the lifecycle instead of refusing it", async () => {
    const { service, changeSet } = await created();

    const updated = await service.setStatus(changeSet.id, "deployed");

    expect(updated.status).toBe("deployed");
    expect(updated.events).toHaveLength(2);
    expect(updated.events.at(-1)).toMatchObject({
      type: "status_changed",
      flags: ["off-lifecycle"],
    });
  });

  it("adds plan items, files, and validations", async () => {
    const { service, changeSet } = await created();

    await service.addPlanItem(changeSet.id, "Define vault registry");
    await service.addFileChanged(changeSet.id, "src/vaults/vaultRegistry.ts");
    await service.addFileChanged(changeSet.id, "src/vaults/vaultRegistry.ts");
    const updated = await service.addValidation(changeSet.id, {
      kind: "test",
      command: "pnpm test",
      status: "passed",
      summary: "Unit tests passed",
    });

    expect(updated.plan).toEqual(["Define vault registry"]);
    expect(updated.filesChanged).toEqual(["src/vaults/vaultRegistry.ts"]);
    expect(updated.testsRun).toHaveLength(1);
    expect(updated.testsRun[0]).toMatchObject({
      kind: "test",
      status: "passed",
      verdict: "passed",
      summary: "Unit tests passed",
      command: "pnpm test",
    });
    expect(updated.events).toHaveLength(5);
    expect(updated.events.at(-1)?.message).toBe("Validation passed: Unit tests passed");
  });

  it("keeps the runner's exit code apart from the verdict and accepts any kind", async () => {
    const { service, changeSet } = await created();

    const updated = await service.addValidation(changeSet.id, {
      kind: "playwright_e2e",
      verdict: "failed",
      runnerExit: 0,
      reason: "Runner exited 0 but two assertions failed",
      executedBy: "ci",
      reportedBy: "claude",
      evidenceUri: "file:///tmp/report.html",
      sha: "abc123",
      summary: "2 of 40 failed",
    });

    expect(updated.testsRun[0]).toMatchObject({
      kind: "playwright_e2e",
      verdict: "failed",
      status: "failed",
      runnerExit: 0,
      reason: "Runner exited 0 but two assertions failed",
      executedBy: "ci",
      reportedBy: "claude",
      evidenceUri: "file:///tmp/report.html",
      sha: "abc123",
    });
    expect(updated.events.at(-1)?.flags).toBeUndefined();
  });

  it("closes a change set with a review summary, and flags a second close", async () => {
    const { service, changeSet } = await created();

    const closed = await service.close(changeSet.id, "Memory ledger bootstrap complete");

    expect(closed.status).toBe("closed");
    expect(closed.closedAt).toBe(closed.updatedAt);
    expect(closed.reviewSummary).toBe("Memory ledger bootstrap complete");
    expect(closed.events.at(-1)).toMatchObject({
      type: "closed",
      message: "Memory ledger bootstrap complete",
    });

    const again = await service.close(changeSet.id, "Again");
    expect(again.status).toBe("closed");
    expect(again.reviewSummary).toBe("Memory ledger bootstrap complete");
    expect(again.events.at(-1)).toMatchObject({ type: "closed", flags: ["after-terminal"] });
  });

  it("rejects unknown change-set ids", async () => {
    const { service } = await created();

    await expect(
      service.appendEvent("cs_20260504_zzzzzz", { type: "note", message: "Nope" }),
    ).rejects.toThrow(ChangeSetNotFoundError);
    await expect(service.events("cs_20260504_zzzzzz")).rejects.toThrow(ChangeSetNotFoundError);
    await expect(service.get("cs_20260504_zzzzzz")).resolves.toBeNull();
  });

  it("returns the last events by default and pages back through the rest", async () => {
    const { service, changeSet } = await created();
    for (let index = 1; index <= 30; index += 1) {
      await service.appendEvent(changeSet.id, { type: "note", message: `note ${index}` });
    }

    const shown = await service.get(changeSet.id);
    expect(shown?.eventCount).toBe(31);
    expect(shown?.events).toHaveLength(20);
    expect(shown?.events[0]?.message).toBe("note 11");
    expect(shown?.events.at(-1)?.message).toBe("note 30");
    expect(shown?.eventsCursor).not.toBeNull();

    const older = await service.events(changeSet.id, {
      limit: 20,
      cursor: shown?.eventsCursor ?? undefined,
    });
    expect(older.events).toHaveLength(11);
    expect(older.events[0]?.type).toBe("created");
    expect(older.events.at(-1)?.message).toBe("note 10");
    expect(older).toMatchObject({ cursor: null, total: 31 });

    expect((await service.get(changeSet.id, { last: 3 }))?.events.map((event) => event.message)).toEqual([
      "note 28",
      "note 29",
      "note 30",
    ]);
    const everything = await service.get(changeSet.id, { all: true });
    expect(everything?.events).toHaveLength(31);
    expect(everything?.eventsCursor).toBeNull();
  });

  it("keeps the whole timeline in the note even when a read is paged", async () => {
    const { service, changeSet, vault } = await created();
    for (let index = 1; index <= 25; index += 1) {
      await service.appendEvent(changeSet.id, { type: "note", message: `note ${index}` });
    }

    const contents = await readFile(join(vault.rootPath, changeSet.obsidianPath), "utf8");
    expect(contents).toContain("note 1\n");
    expect(contents).toContain("note 25\n");
  });
});

describe("ChangeSetService.list (event log)", () => {
  it("filters by project, status and links, without timelines", async () => {
    const { changeSets: service, projects } = await createFixture();
    await projects.init({ projectId: "homelab" });

    const first = await service.create({ projectId: "agent-runtime", goal: "First", source: "cli" });
    const second = await service.create({
      projectId: "homelab",
      goal: "Second",
      source: "cli",
      links: { branch: "feature-x" },
    });
    await service.setStatus(second.id, "planning");

    const all = await service.list();
    expect(all.map((changeSet) => changeSet.id)).toEqual([first.id, second.id]);
    expect(all[0]).not.toHaveProperty("events");

    await expect(service.list({ projectId: "homelab" })).resolves.toMatchObject([{ id: second.id }]);
    await expect(service.list({ status: "planning" })).resolves.toMatchObject([{ id: second.id }]);
    await expect(service.list({ branch: "feature-x" })).resolves.toMatchObject([{ id: second.id }]);
    await expect(
      service.list({ projectId: "agent-runtime", status: "planning" }),
    ).resolves.toEqual([]);
  });
});

describe("conflicts in the change-set view and note", () => {
  it("shows two status changes made without seeing each other as one callout", async () => {
    const fixture = await createFixture();
    const { vault, changeSets: service, engine } = fixture;
    const created = await service.create({ projectId: "agent-runtime", goal: "Contested", source: "cli" });
    await service.setStatus(created.id, "planning");
    const planning = (await engine.head(`ledger/${created.id}/status`))?.entryId as string;
    // A second writer sets the status from the state it saw before that.
    const other = fixture.open({ session: "s2" });
    const stale = await other.engine.emit({
      target: `ledger/${created.id}/status`,
      kind: "status_changed",
      base: null,
      body: { text: "Status changed to failed", status: "failed" },
    });

    const shown = await service.get(created.id);
    expect(shown?.status).toBe("failed");
    expect(shown?.conflicts).toEqual([
      {
        part: "status",
        entryId: stale.entry.id,
        writer: "test:s2@alpha",
        value: "failed",
        at: stale.entry.ts,
        over: { entryId: planning, writer: "test:s1@alpha", value: "planning" },
      },
    ]);
    const note = await readFile(join(vault.rootPath, created.obsidianPath), "utf8");
    expect(note).toContain(
      [
        "> [!warning] Conflict on status",
        `> \`failed\` by test:s2@alpha at ${stale.entry.ts} was written without seeing \`planning\` by test:s1@alpha.`,
        "> Both are recorded, and `failed` is in effect. Write the status again to settle it.",
      ].join("\n"),
    );
    expect(note.match(/\[!warning\]/g)).toHaveLength(1);

    // A write made on top of the current head settles it.
    const settled = await service.setStatus(created.id, "planning");
    expect(settled.conflicts).toBeUndefined();
    expect(await readFile(join(vault.rootPath, created.obsidianPath), "utf8")).not.toContain(
      "[!warning]",
    );
  });
});

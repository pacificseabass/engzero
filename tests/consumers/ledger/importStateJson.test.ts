import { rm } from "node:fs/promises";

import { afterEach, describe, expect, it } from "vitest";

import type { ChangeSet as LegacyChangeSet } from "../../../src/changeSets/changeSetTypes.js";
import {
  IMPORT_CLIENT,
  IMPORT_SESSION,
  IMPORT_TARGET,
  differingFields,
  verifyStateJson,
  importStateJson,
} from "../../../src/consumers/ledger/importStateJson.js";
import type { ChangeSet } from "../../../src/consumers/ledger/ledgerTypes.js";
import type { AgentRuntimeState } from "../../../src/state/stateTypes.js";
import { buildLegacyState } from "../../helpers/legacyState.js";
import { createLogFixture } from "../../helpers/logFixture.js";

type Fixture = Awaited<ReturnType<typeof createLogFixture>>;
const fixtures: Fixture[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(fixtures.map((fixture) => fixture.cleanup()));
  fixtures.length = 0;
  await Promise.all(tempDirs.map((path) => rm(path, { recursive: true, force: true })));
  tempDirs.length = 0;
});

async function setup() {
  const fixture = await createLogFixture();
  fixtures.push(fixture);
  const legacy = await buildLegacyState();
  tempDirs.push(legacy.vaultDir);

  const importFrom = (state: AgentRuntimeState, host: string) => {
    const session = fixture.open({ client: IMPORT_CLIENT, session: IMPORT_SESSION, host });

    return importStateJson(session.engine, state, {
      sourcePath: `/machines/${host}/state.json`,
      sourceText: JSON.stringify(state),
      host,
    });
  };

  return { ...fixture, ...legacy, importFrom };
}

/** The parts of a change set `state.json` knew about, in a comparable shape. */
function comparable(changeSet: LegacyChangeSet | ChangeSet, eventIds?: Set<string>) {
  const events = changeSet.events
    .filter((event) => eventIds === undefined || eventIds.has(event.id))
    .map((event) => ({
      id: event.id,
      timestamp: event.timestamp,
      type: event.type,
      message: event.message,
      ...(event.data === undefined ? {} : { data: event.data }),
    }));
  const testsRun = changeSet.testsRun
    .map((validation) => ({
      id: validation.id,
      timestamp: validation.timestamp,
      kind: validation.kind,
      status: validation.status,
      summary: validation.summary,
      ...(validation.command === undefined ? {} : { command: validation.command }),
      ...(validation.logPath === undefined ? {} : { logPath: validation.logPath }),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));

  return {
    id: changeSet.id,
    projectId: changeSet.projectId,
    title: changeSet.title,
    goal: changeSet.goal,
    source: changeSet.source,
    status: changeSet.status,
    riskLevel: changeSet.riskLevel,
    createdAt: changeSet.createdAt,
    updatedAt: changeSet.updatedAt,
    closedAt: changeSet.closedAt,
    obsidianPath: changeSet.obsidianPath,
    plan: changeSet.plan,
    filesChanged: changeSet.filesChanged,
    reviewSummary: changeSet.reviewSummary,
    deploymentImpact: changeSet.deploymentImpact,
    rollbackNotes: changeSet.rollbackNotes,
    memoryUpdates: changeSet.memoryUpdates,
    modelTrace: changeSet.modelTrace,
    testsRun,
    events,
  };
}

describe("importStateJson", () => {
  it("imports every change set losslessly", async () => {
    const { state, importFrom, changeSets, projects } = await setup();

    const report = await importFrom(state, "alpha");

    expect(report.mismatches).toEqual([]);
    expect(report.source).toEqual({ projects: 2, changeSets: 3, events: 16, validations: 3 });
    expect((await projects.list()).map((project) => project.projectId)).toEqual(["demo", "homelab"]);
    expect(await projects.get("demo")).toEqual(state.projects.demo);

    for (const source of Object.values(state.changeSets)) {
      const imported = await changeSets.get(source.id, { all: true });
      expect(imported).not.toBeNull();
      const original = new Set(source.events.map((event) => event.id));

      expect(comparable(imported as ChangeSet, original)).toEqual(comparable(source));
      // Entries are written by the import writer at import time, and keep the
      // original time as their action time.
      expect(imported?.events.every((event) => event.writer === "import:state-json@alpha")).toBe(true);
    }
  });

  it("puts each old event on the target that carries its meaning", async () => {
    const { state, ids, importFrom, engine } = await setup();
    await importFrom(state, "alpha");

    const targetsByKind = new Map<string, Set<string>>();
    const page = await engine.query({ scope: `ledger/${ids.busy}`, limit: 200 });
    for (const { entry } of page.entries) {
      const leaf = entry.target.split("/").at(-1) as string;
      targetsByKind.set(entry.kind, (targetsByKind.get(entry.kind) ?? new Set()).add(leaf));
    }

    expect(Object.fromEntries([...targetsByKind].map(([kind, leaves]) => [kind, [...leaves]]))).toEqual({
      created: ["meta"],
      status_changed: ["status"],
      plan_updated: ["plan"],
      file_changed: ["files"],
      note: ["events"],
      failure_recorded: ["events"],
      validation_recorded: ["validations"],
    });
    // One entry per old event: nothing is listed twice in the timeline.
    const eventIds = page.entries.map((item) => item.entry.body.eventId).filter(Boolean);
    expect(new Set(eventIds).size).toBe(eventIds.length);
    expect(eventIds).toHaveLength(state.changeSets[ids.busy]?.events.length as number);
  });

  it("adds what the events do not account for, and marks it", async () => {
    const { state, ids, importFrom, engine, changeSets } = await setup();
    const report = await importFrom(state, "alpha");

    const page = await engine.query({ scope: `ledger/${ids.busy}`, limit: 200 });
    const synthetic = page.entries.filter((item) => item.entry.body.synthetic === true);

    expect(synthetic.map((item) => item.entry.body.text).sort()).toEqual([
      "File changed: docs/notes.md",
      "Plan item added: Added by hand",
      "Validation skipped: Checked by eye",
    ]);
    // The hand-set status on the quiet change set, off the lifecycle, is
    // accepted and flagged.
    const quiet = await changeSets.get(ids.quiet, { all: true });
    expect(quiet?.status).toBe("deployed");
    expect(quiet?.events.at(-1)).toMatchObject({
      message: "Status imported as deployed",
      flags: ["off-lifecycle"],
    });
    expect(report.written.reconciled).toBe(4);
  });

  it("carries meta that was edited after the last event", async () => {
    const { state, ids, importFrom, changeSets } = await setup();
    // Closed with one summary, which was then rewritten in the file.
    const closed = state.changeSets[ids.closed] as LegacyChangeSet;
    closed.reviewSummary = "Reviewed by hand";
    closed.updatedAt = "2030-01-01T00:00:00.000Z";

    const report = await importFrom(state, "alpha");
    const imported = await changeSets.get(ids.closed, { all: true });

    expect(report.mismatches).toEqual([]);
    expect(imported).toMatchObject({
      status: "closed",
      reviewSummary: "Reviewed by hand",
      updatedAt: "2030-01-01T00:00:00.000Z",
    });
    expect(imported?.events.map((event) => event.message)).toContain("Change set meta imported");
  });

  it("writes nothing when the same file is imported again", async () => {
    const { state, importFrom, engine } = await setup();
    const first = await importFrom(state, "alpha");
    const entries = await engine.count();

    const second = await importFrom(state, "alpha");

    expect(first.written.entries).toBeGreaterThan(0);
    expect(second.written).toEqual({ entries: 0, lessons: 0, reconciled: 0 });
    expect(second.mismatches).toEqual([]);
    expect(await engine.count()).toBe(entries);
  });

  it("writes nothing when another host already imported the same file", async () => {
    const { state, importFrom, engine } = await setup();
    await importFrom(state, "alpha");
    const before = await engine.count();
    const report = await importFrom(state, "beta");
    expect(report.written.entries).toBe(0);
    expect(await engine.count()).toBe(before);
  });

  it("extracts lessons as proposed memory entries that point at their event", async () => {
    const { state, ids, importFrom, engine } = await setup();
    const report = await importFrom(state, "alpha");

    const lessons = await engine.query({ prefix: "memory/sqlite-lesson", limit: 10 });
    const lesson = lessons.entries[0]?.entry;
    const source = state.changeSets[ids.busy]?.events.find((event) =>
      event.message.startsWith("sqlite-lesson/v1"),
    );

    expect(report.written.lessons).toBe(1);
    expect(lesson).toMatchObject({
      target: "memory/sqlite-lesson-v1-wal-over-file-sync",
      kind: "promote",
      body: {
        disposition: "proposed",
        schema: "sqlite-lesson/v1",
        lesson: { key: "wal-over-file-sync", rule: "Never sync a SQLite file" },
        source: { changeSetId: ids.busy, eventId: source?.id },
      },
      cause: { actionTs: source?.timestamp },
    });
    const parent = await engine.entry(lesson?.parents[0] as string);
    expect(parent?.entry.body.eventId).toBe(source?.id);
  });

  it("keeps the record doctor compares against, and the top-level memory refs", async () => {
    const { state, importFrom, engine } = await setup();
    await importFrom(state, "alpha");

    const record = (await engine.query({ target: IMPORT_TARGET, limit: 5 })).entries[0]?.entry;
    expect(record?.body).toMatchObject({
      host: "alpha",
      sourcePath: "/machines/alpha/state.json",
      counts: { projects: 2, changeSets: 3, events: 16, validations: 3 },
    });
    expect((await engine.query({ target: "memory/mem-1", limit: 5 })).entries[0]?.entry.body).toMatchObject({
      text: "WAL lesson",
      ref: { id: "mem_1", obsidianPath: "03-Lessons/wal.md" },
    });
  });

  it("does not mistake a repeated event id for a retry", async () => {
    const { state, ids, importFrom, changeSets } = await setup();
    const busy = state.changeSets[ids.busy] as LegacyChangeSet;
    const repeated = busy.events.find((event) => event.type === "failure_recorded");
    busy.events.push({ ...(repeated as NonNullable<typeof repeated>), message: "Same id, later event" });

    const report = await importFrom(state, "alpha");
    const imported = await changeSets.get(ids.busy, { all: true });

    expect(report.mismatches).toEqual([]);
    expect(imported?.events.map((event) => event.message)).toContain("Same id, later event");
    expect(imported?.events.map((event) => event.message)).toContain("Build failed once");
  });

  it("preserves distinct events on two hosts even if the short ids collide", async () => {
    const { state, ids, importFrom, changeSets, engine } = await setup();
    await importFrom(state, "alpha");
    const busy = state.changeSets[ids.busy]!;
    const first = busy.events.find((event) => event.type === "failure_recorded")!;
    busy.events.push({ ...first, message: "A different failure on beta" });
    await importFrom(state, "beta");
    const imported = await changeSets.get(busy.id, { all: true });
    expect(imported?.events.filter((event) => event.id === first.id).map((event) => event.message))
      .toEqual([first.message, "A different failure on beta"]);
    expect((await verifyStateJson(engine, state)).ok).toBe(true);
  });

  it("merges a second machine's file without repeating shared history", async () => {
    const { state, ids, importFrom, changeSets, engine } = await setup();
    await importFrom(state, "alpha");
    const before = await changeSets.get(ids.busy, { all: true });

    // The second machine has the same change set with one more event, and a
    // change set the first machine never saw.
    const second = structuredClone(state);
    const busy = second.changeSets[ids.busy] as LegacyChangeSet;
    busy.events.push({
      id: "evt_beta01",
      timestamp: "2026-03-01T00:00:00.000Z",
      type: "note",
      message: "Written on beta",
    });
    busy.updatedAt = "2026-03-01T00:00:00.000Z";
    const only = structuredClone(second.changeSets[ids.closed] as LegacyChangeSet);
    only.id = "cs_20260301_betaonly";
    only.events = only.events.map((event, index) => ({ ...event, id: `evt_only${index}` }));
    second.changeSets[only.id] = only;

    const report = await importFrom(second, "beta");
    const after = await changeSets.get(ids.busy, { all: true });

    expect(report.projectsSkipped).toEqual(["demo", "homelab"]);
    expect(report.orphanRoots).toEqual([only.id]);
    expect(after?.eventCount).toBe((before?.eventCount as number) + 1);
    expect(after?.events.at(-1)).toMatchObject({
      message: "Written on beta",
      writer: "import:state-json@beta",
    });
    expect((await engine.flags({ reason: "orphan-root" })).length).toBe(1);
    expect((await changeSets.get(only.id))?.events[0]?.flags).toEqual(["orphan-root"]);
    // Nothing from the first import was flagged as an orphan.
    expect((await changeSets.get(ids.closed))?.events[0]?.flags).toBeUndefined();
  });

  it("fails verification when one occurrence of an event id is missing", async () => {
    const { state, ids, importFrom, engine } = await setup();
    await importFrom(state, "alpha");
    expect((await verifyStateJson(engine, state)).ok).toBe(true);
    const busy = state.changeSets[ids.busy]!;
    busy.events.push({ ...busy.events[0]!, message: "A second occurrence" });
    const result = await verifyStateJson(engine, state);
    expect(result.events.found).toBe(result.events.source - 1);
    expect(result.ok).toBe(false);
  });

  it("reports the fields that do not match", () => {
    const source = {
      projectId: "demo",
      title: "t",
      status: "planning",
      plan: ["a", "b"],
    } as unknown as LegacyChangeSet;

    expect(differingFields(source, undefined)).toEqual(["missing"]);
    expect(
      differingFields(source, {
        ...source,
        status: "closed",
        plan: ["a"],
      } as never),
    ).toEqual(["status", "plan"]);
  });
});

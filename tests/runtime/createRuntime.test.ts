import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";
import { stringify } from "yaml";

import type { AgentRuntimeConfig } from "../../src/config/configSchema.js";
import { renderProjectManifestNote } from "../../src/projects/projectManifest.js";
import { renderChangeSetNote } from "../../src/changeSets/changeSetRenderer.js";
import { type Runtime, createRuntime, loadRuntime } from "../../src/runtime/createRuntime.js";
import { formatDoctorReport, runDoctor } from "../../src/runtime/doctor.js";
import { importStateJsonFile } from "../../src/runtime/importStateJson.js";
import { createEmptyState } from "../../src/state/stateTypes.js";
import { JsonStateStore } from "../../src/state/jsonStateStore.js";

import { buildLegacyState } from "../helpers/legacyState.js";

const tempDirs: string[] = [];
const runtimes: Runtime[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(runtimes.map((runtime) => runtime.close().catch(() => undefined)));
  runtimes.length = 0;
  await Promise.all(tempDirs.map((path) => rm(path, { recursive: true, force: true })));
  tempDirs.length = 0;
});

async function createFixture() {
  const rootPath = await mkdtemp(join(tmpdir(), "engzero-runtime-"));
  tempDirs.push(rootPath);
  const configPath = join(rootPath, "config.yaml");
  const config: AgentRuntimeConfig = {
    agent: { name: "engzero", timezone: "UTC" },
    state: { type: "json", path: join(rootPath, "state", "state.json") },
    vaults: [{
      id: "agent",
      label: "Agent Vault",
      rootPath: join(rootPath, "vault"),
      capabilities: ["read", "write", "append"],
    }],
    projects: { defaultProjectId: "demo" },
  };
  await writeFile(configPath, stringify({
    agent: config.agent,
    state: config.state,
    vaults: config.vaults.map(({ rootPath, ...vault }) => ({ ...vault, root_path: rootPath })),
    projects: { default_project_id: "demo" },
  }));

  return { rootPath, configPath, config };
}

describe("runtime construction", () => {
  it("keeps doctor usable for open log entries with non-text bodies", async () => {
    const { rootPath, config } = await createFixture();
    config.state = { type: "log", path: join(rootPath, "log-state") };
    const runtime = createRuntime(config);
    runtimes.push(runtime);
    await runtime.engine!.emit({ target: "notes/example", kind: "note", cause: { via: "cli" },
      body: JSON.parse('{"text":12}') });
    const report = await runDoctor(config);
    expect(report.shellDamaged).toBe(0);
  });

  it("reports an invalid import marker without crashing the doctor formatter", async () => {
    const { rootPath, config } = await createFixture();
    config.state = { type: "log", path: join(rootPath, "log-state") };
    const runtime = createRuntime(config, { writer: { client: "import" } });
    runtimes.push(runtime);
    const entry = await runtime.engine!.emit({ target: "sys/import", kind: "import", body: {} });
    const report = await runDoctor(config);
    expect(formatDoctorReport(report)).toContain(entry.entry.id);
    expect(report.imports).toEqual([]);
  });

  it("verifies the file doctor read even if a later open would see an empty store", async () => {
    const { rootPath, config } = await createFixture();
    config.state = { type: "log", path: join(rootPath, "log-state") };
    const { state, vaultDir } = await buildLegacyState();
    tempDirs.push(vaultDir);
    const path = join(rootPath, "source.json");
    await writeFile(path, JSON.stringify(state));
    // A second JsonStateStore.load would return an empty state if the file disappeared.
    vi.spyOn(JsonStateStore.prototype, "load").mockResolvedValueOnce(createEmptyState());

    const report = await runDoctor(config, { stateJson: path });
    expect(report.verification?.changeSets.source).toBe(Object.keys(state.changeSets).length);
    expect(report.verification?.ok).toBe(false);
  });

  it("imports the same source bytes it records as completed", async () => {
    const { rootPath, config } = await createFixture();
    const sourcePath = join(rootPath, "original.json");
    const state = { ...createEmptyState(), memoryUpdates: { one: { id: "one", summary: "Keep me" } } };
    await writeFile(sourcePath, JSON.stringify(state));
    const load = JsonStateStore.prototype.load;
    vi.spyOn(JsonStateStore.prototype, "load").mockImplementationOnce(async function (this: JsonStateStore) {
      // Model an atomic replacement between reading the digest and reopening the file.
      await writeFile(sourcePath, JSON.stringify(createEmptyState()));
      return load.call(this);
    });

    const result = await importStateJsonFile({
      ...config, state: { type: "log", path: join(rootPath, "log-state") },
    }, sourcePath);
    expect(result.report.written.entries).toBe(2); // The memory reference and the completion record.
  });

  it("assembles and loads runtimes without writing files, probing vaults, or logging", async () => {
    const { rootPath, configPath, config } = await createFixture();
    const output = ["log", "error", "warn", "info", "debug"] as const;
    const spies = output.map((method) => vi.spyOn(console, method).mockImplementation(() => {}));

    const runtime = createRuntime(config);
    const loaded = await loadRuntime({
      path: configPath,
      env: { ENGZERO_CONFIG: join(rootPath, "missing-config.yaml") },
      homeDir: rootPath,
    });

    expect(runtime.config).toEqual(config);
    expect(loaded.config).toEqual(config);
    expect(loaded.vaults.list()).toEqual(config.vaults);
    // Neither the state directory nor the nonexistent vault should be created.
    await expect(readdir(rootPath)).resolves.toEqual(["config.yaml"]);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it("shares state across project and change-set operations and persists it across runtimes", async () => {
    const { configPath, config } = await createFixture();
    const options = { env: { ENGZERO_CONFIG: configPath } };
    const runtime = await loadRuntime(options);
    const { project, note } = await runtime.projects.init({
      projectId: "demo",
      name: "Demo Project",
    });
    await expect(runtime.projects.get("demo")).resolves.toEqual(project);

    const changeSet = await runtime.changeSets.create({
      projectId: "demo",
      goal: "Record shared runtime work",
      source: "cli",
    });
    const updated = await runtime.changeSets.addPlanItem(changeSet.id, "Extract runtime construction");

    const reloaded = await loadRuntime(options);
    await expect(reloaded.projects.list()).resolves.toEqual([project]);
    await expect(reloaded.changeSets.get(changeSet.id)).resolves.toEqual(updated);
    await expect(reloaded.changeSets.list({ projectId: "demo" })).resolves.toEqual([updated]);
    const state = await new JsonStateStore(config.state.path).load();
    expect(state.version).toBe(1);
    expect(state.projects.demo).toEqual(project);
    expect(state.changeSets[changeSet.id]).toEqual(updated);
    await expect(readFile(note.absolutePath, "utf8")).resolves.toBe(renderProjectManifestNote(project));
    await expect(readFile(join(config.vaults[0].rootPath, updated.obsidianPath), "utf8"))
      .resolves.toBe(renderChangeSetNote(updated).contents);

    // A runtime keeps service instances, but does not cache their stored records.
    await reloaded.changeSets.appendEvent(changeSet.id, { type: "note", message: "Written by another runtime" });
    expect((await runtime.changeSets.get(changeSet.id))?.events.at(-1)?.message)
      .toBe("Written by another runtime");
  });

  it("keeps runtimes for different configurations independent", async () => {
    const firstFixture = await createFixture();
    const secondFixture = await createFixture();
    const first = createRuntime(firstFixture.config);
    const second = createRuntime(secondFixture.config);

    await first.projects.init({ projectId: "demo" });

    await expect(first.projects.list()).resolves.toHaveLength(1);
    await expect(second.projects.list()).resolves.toEqual([]);
    await expect(second.changeSets.list()).resolves.toEqual([]);
    await expect(readdir(secondFixture.rootPath)).resolves.toEqual(["config.yaml"]);
  });
});

describe("runtime construction on the event log", () => {
  async function createLogFixture() {
    const rootPath = await mkdtemp(join(tmpdir(), "engzero-runtime-log-"));
    tempDirs.push(rootPath);
    const configPath = join(rootPath, "config.yaml");
    const config: AgentRuntimeConfig = {
      agent: { name: "engzero", timezone: "UTC" },
      state: { type: "log", path: join(rootPath, "state") },
      vaults: [{
        id: "agent",
        label: "Agent Vault",
        rootPath: join(rootPath, "vault"),
        capabilities: ["read", "write", "append"],
      }],
      projects: { defaultProjectId: "demo" },
    };
    await writeFile(configPath, stringify({
      agent: config.agent,
      state: config.state,
      vaults: config.vaults.map(({ rootPath, ...vault }) => ({ ...vault, root_path: rootPath })),
      projects: { default_project_id: "demo" },
    }));
    const open = async () => {
      const runtime = await loadRuntime({ env: { ENGZERO_CONFIG: configPath } });
      runtimes.push(runtime);

      return runtime;
    };

    return { rootPath, configPath, config, open };
  }

  it("assembles and loads runtimes without writing files or logging", async () => {
    const { rootPath, config, open } = await createLogFixture();
    const output = ["log", "error", "warn", "info", "debug"] as const;
    const spies = output.map((method) => vi.spyOn(console, method).mockImplementation(() => {}));

    const runtime = createRuntime(config);
    runtimes.push(runtime);
    const loaded = await open();

    expect(loaded.config).toEqual(config);
    expect(runtime.engine).toBeDefined();
    await expect(readdir(rootPath)).resolves.toEqual(["config.yaml"]);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it("takes the writer from the options it is given", () => {
    const runtime = createRuntime(
      { agent: { name: "e", timezone: "UTC" }, state: { type: "log", path: "/nowhere" }, vaults: [], projects: {} },
      { writer: { client: "daemon:sync", session: "d1", host: "tlaloc", env: {} } },
    );
    runtimes.push(runtime);

    expect(runtime.engine?.writer).toBe("daemon:sync:d1@tlaloc");
  });

  it("shares state across operations and persists it in the log across runtimes", async () => {
    const { rootPath, config, open } = await createLogFixture();
    const runtime = await open();
    const { project, note } = await runtime.projects.init({ projectId: "demo", name: "Demo Project" });
    await expect(runtime.projects.get("demo")).resolves.toEqual(project);

    const changeSet = await runtime.changeSets.create({
      projectId: "demo",
      goal: "Record shared runtime work",
      source: "cli",
    });
    const updated = await runtime.changeSets.addPlanItem(changeSet.id, "Extract runtime construction");
    expect(updated.plan).toEqual(["Extract runtime construction"]);

    const reloaded = await open();
    await expect(reloaded.projects.list()).resolves.toEqual([project]);
    await expect(reloaded.changeSets.get(changeSet.id)).resolves.toEqual(updated);
    await expect(reloaded.changeSets.list({ projectId: "demo" })).resolves.toMatchObject([
      { id: changeSet.id, plan: ["Extract runtime construction"] },
    ]);
    await expect(readFile(note.absolutePath, "utf8")).resolves.toBe(renderProjectManifestNote(project));
    await expect(readFile(join(config.vaults[0].rootPath, updated.obsidianPath), "utf8"))
      .resolves.toBe(renderChangeSetNote(updated).contents);

    // The state directory holds the log, the index beside it, and the locks.
    expect((await readdir(join(rootPath, "state"))).sort()).toEqual(
      expect.arrayContaining(["index.sqlite", "locks", "log"]),
    );

    // A runtime keeps service instances, but does not cache what is stored.
    await reloaded.changeSets.appendEvent(changeSet.id, { type: "note", message: "Written by another runtime" });
    expect((await runtime.changeSets.get(changeSet.id))?.events.at(-1)?.message)
      .toBe("Written by another runtime");
  });

  it("closes the writer's segment so other machines can read it", async () => {
    const { rootPath, open } = await createLogFixture();
    const runtime = await open();
    await runtime.projects.init({ projectId: "demo" });
    const logDir = join(rootPath, "state", "log");
    const [writerDir] = await readdir(logDir);

    expect(await readdir(join(logDir, writerDir as string))).toEqual(["00000001.ndjson.open"]);
    await runtime.close();
    expect(await readdir(join(logDir, writerDir as string))).toEqual(["00000001.ndjson"]);
  });

  it("compacts on exit when a snapshot is due, and not otherwise", async () => {
    const { rootPath, config } = await createLogFixture();
    const snapshots = async () =>
      readdir(join(rootPath, "state", "log", "__snapshot__")).catch(() => [] as string[]);
    const session = async (compaction?: AgentRuntimeConfig["state"]["compaction"]) => {
      const runtime = createRuntime({ ...config, state: { ...config.state, compaction } });
      runtimes.push(runtime);

      return runtime;
    };

    // A log that began moments ago is not due on the default weekly cadence.
    const first = await session();
    await first.projects.init({ projectId: "demo" });
    await first.close();
    expect(await snapshots()).toEqual([]);

    // Turned off: never, however short the cadence.
    const off = await session({ auto: false, cadenceDays: 1e-9 });
    await off.projects.list();
    await off.close();
    expect(await snapshots()).toEqual([]);

    // Due: the exiting process takes the snapshot.
    const due = await session({ cadenceDays: 1e-9 });
    await due.projects.list();
    await due.close();
    expect(await snapshots()).toHaveLength(1);

    // A runtime that was never used does not open the log just to compact it.
    const unused = await session({ cadenceDays: 1e-9 });
    await unused.close();
    expect(await snapshots()).toHaveLength(1);

    const after = await session();
    await expect(after.projects.list()).resolves.toMatchObject([{ projectId: "demo" }]);
  });
});

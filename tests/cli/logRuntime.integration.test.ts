import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { afterEach, describe, expect, it } from "vitest";
import { stringify } from "yaml";

import { renderChangeSetNote } from "../../src/changeSets/changeSetRenderer.js";
import type { ChangeSet, ChangeSetSummary } from "../../src/consumers/ledger/ledgerTypes.js";
import { renderProjectManifestNote } from "../../src/projects/projectManifest.js";
import type { ProjectManifest } from "../../src/projects/projectTypes.js";
import type { ImportResult } from "../../src/runtime/importStateJson.js";
import { buildLegacyState } from "../helpers/legacyState.js";

const execute = promisify(execFile);
const require = createRequire(import.meta.url);
const projectRoot = fileURLToPath(new URL("../../", import.meta.url));
const tsxCli = require.resolve("tsx/cli");
const cliPath = join(projectRoot, "src", "cli", "index.ts");
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.map((path) => rm(path, { recursive: true, force: true })));
  tempDirs.length = 0;
});

export async function createCliFixture() {
  const rootPath = await mkdtemp(join(tmpdir(), "engzero-cli-log-"));
  tempDirs.push(rootPath);
  const vaultPath = join(rootPath, "vault");
  const statePath = join(rootPath, "state");
  const configPath = join(rootPath, "config.yaml");
  await mkdir(vaultPath);
  await writeFile(configPath, stringify({
    state: { type: "log", path: statePath },
    vaults: [{
      id: "agent",
      label: "Agent Vault",
      root_path: vaultPath,
      capabilities: ["read", "write", "append"],
    }],
  }));

  async function run(args: string[], options: { stdin?: string; env?: NodeJS.ProcessEnv } = {}) {
    try {
      const child = execute(process.execPath, [tsxCli, cliPath, ...args], {
        cwd: rootPath,
        env: {
          ...process.env,
          ENGZERO_CONFIG: configPath,
          ENGZERO_CLIENT: "cli",
          ENGZERO_SESSION: "tester",
          ENGZERO_HOST: "alpha",
          ...options.env,
        },
        maxBuffer: 32 * 1024 * 1024,
      });
      if (options.stdin !== undefined) {
        child.child.stdin?.end(options.stdin);
      }

      return { code: 0, ...(await child) };
    } catch (error) {
      const failure = error as Error & { code?: number; stdout?: string; stderr?: string };
      if (typeof failure.code !== "number") throw error;
      return { code: failure.code, stdout: failure.stdout ?? "", stderr: failure.stderr ?? "" };
    }
  }

  async function json<T>(...args: string[]): Promise<T> {
    const result = await run([...args, "--json"]);
    expect(result.stderr).toBe("");
    expect(result.code).toBe(0);
    return JSON.parse(result.stdout) as T;
  }

  return { rootPath, vaultPath, statePath, configPath, run, json };
}

describe("CLI on the event log", () => {
  it("runs the project and change-set workflow against the log", async () => {
    const { vaultPath, statePath, json } = await createCliFixture();
    const project = await json<ProjectManifest>("project", "init", "demo", "--name", "Demo Project");
    expect(await json("project", "show", "demo")).toEqual(project);
    expect(await json("project", "list")).toEqual([project]);
    await expect(readFile(join(vaultPath, "04-Projects/demo/ProjectManifest.md"), "utf8"))
      .resolves.toBe(renderProjectManifestNote(project));

    const created = await json<ChangeSet>(
      "change-set", "create", "--project", "demo", "--goal", "Refactor runtime", "--risk", "low",
    );
    expect(created).toMatchObject({
      projectId: "demo",
      source: "cli",
      status: "created",
      riskLevel: "low",
      eventCount: 1,
    });
    expect(created.events[0]).toMatchObject({ type: "created", writer: "cli:tester@alpha" });
    expect(await json("change-set", "show", created.id)).toEqual(created);

    const listed = await json<ChangeSetSummary[]>("change-set", "list", "--project", "demo", "--status", "created");
    expect(listed).toMatchObject([{ id: created.id, status: "created" }]);
    expect(listed[0]).not.toHaveProperty("events");

    await json("change-set", "status", created.id, "planning");
    await json("change-set", "event", created.id, "--message", "Started refactor");
    await json("change-set", "plan", "add", created.id, "--item", "Extract factory");
    await json("change-set", "file", "add", created.id, "--path", "src/runtime/createRuntime.ts");
    await json(
      "change-set", "validation", "add", created.id, "--kind", "test", "--status", "passed",
      "--summary", "Tests passed", "--command", "pnpm test",
    );
    const closed = await json<ChangeSet>("change-set", "close", created.id, "--summary", "Refactor verified");
    expect(closed).toMatchObject({
      status: "closed",
      reviewSummary: "Refactor verified",
      plan: ["Extract factory"],
      filesChanged: ["src/runtime/createRuntime.ts"],
      testsRun: [{ kind: "test", status: "passed", verdict: "passed", summary: "Tests passed", command: "pnpm test" }],
      eventCount: 7,
    });
    expect(closed.events.map((event) => event.type)).toEqual([
      "created",
      "status_changed",
      "note",
      "plan_updated",
      "file_changed",
      "validation_recorded",
      "closed",
    ]);
    await expect(readFile(join(vaultPath, closed.obsidianPath), "utf8"))
      .resolves.toBe(renderChangeSetNote(closed).contents);

    // Every command was its own process writing as the same session. Each
    // left a closed segment, and nothing is left open or locked.
    const writerDir = join(statePath, "log", "cli~tester@alpha");
    const segments = await readdir(writerDir);
    expect(segments).toHaveLength(8);
    expect(segments.every((name) => /^\d{8}\.ndjson$/.test(name))).toBe(true);
    expect(await readdir(join(statePath, "locks"))).toEqual([]);
  }, 120_000);

  it("records a transition outside the lifecycle instead of failing", async () => {
    const { run, json } = await createCliFixture();
    await json("project", "init", "demo");
    const created = await json<ChangeSet>("change-set", "create", "--project", "demo", "--goal", "Daemon work");

    const moved = await json<ChangeSet>("change-set", "status", created.id, "executing");
    expect(moved.status).toBe("executing");
    expect(moved.events.at(-1)).toMatchObject({ type: "status_changed", flags: ["off-lifecycle"] });

    expect(await run(["change-set", "show", "cs_20260101_zzzzzz"])).toMatchObject({
      code: 1,
      stderr: "ChangeSetNotFoundError: Change set not found: cs_20260101_zzzzzz\n",
    });
    expect(await run(["project", "init", "demo"])).toMatchObject({
      code: 1,
      stderr: "ProjectAlreadyExistsError: Project already exists: demo\n",
    });
  }, 120_000);
});

describe("engzero import state-json", () => {
  it("imports a state.json, renders its notes, and does nothing the second time", async () => {
    const { rootPath, vaultPath, run, json } = await createCliFixture();
    const { state, vaultDir, ids } = await buildLegacyState();
    tempDirs.push(vaultDir);
    const source = join(rootPath, "old-state.json");
    await writeFile(source, JSON.stringify(state, null, 2));

    const first = await run(["import", "state-json", source]);
    expect(first.stderr).toBe("");
    expect(first.code).toBe(0);
    expect(first.stdout).toContain(`Imported ${source} as import:state-json@alpha\n`);
    expect(first.stdout).toContain("  source: 2 projects, 3 change sets, 16 events, 3 validations\n");
    expect(first.stdout).toMatch(/ {2}written: \d+ entries \(1 lessons, 4 added to match state\)\n/);
    expect(first.stdout).toContain("  notes: 5 written\n");
    expect(first.stdout).not.toContain("MISMATCH");

    // The imported change sets read back through the normal commands, and
    // their notes are in this machine's vault.
    const busy = await json<ChangeSet>("change-set", "show", ids.busy);
    expect(busy).toMatchObject({
      status: "validating",
      plan: ["Map events to targets", "Write the round trip test", "Added by hand"],
      // 13 events from the file and 3 entries added to match its state.
      eventCount: 16,
    });
    await expect(readFile(join(vaultPath, busy.obsidianPath), "utf8")).resolves.toContain(
      "took over the branch",
    );
    expect(await json<ChangeSetSummary[]>("change-set", "list")).toHaveLength(3);

    const again = await json<ImportResult>("import", "state-json", source);
    expect(again.report.written).toEqual({ entries: 0, lessons: 0, reconciled: 0 });
    expect(again.report.mismatches).toEqual([]);
    expect((await run(["import", "state-json", source])).stdout).toContain(
      "  written: nothing new (already imported)\n",
    );
  }, 120_000);

  it("names the machine the file came from when told", async () => {
    const { rootPath, json } = await createCliFixture();
    const { state, vaultDir } = await buildLegacyState();
    tempDirs.push(vaultDir);
    const source = join(rootPath, "laptop-state.json");
    await writeFile(source, JSON.stringify(state));

    const result = await json<ImportResult>("import", "state-json", source, "--host", "laptop");

    expect(result.writer).toBe("import:state-json@laptop");
  }, 120_000);

  it("fails clearly for a missing file, and when state is not the event log", async () => {
    const { rootPath, configPath, run } = await createCliFixture();

    const missing = await run(["import", "state-json", join(rootPath, "nope.json")]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toMatch(/^RuntimeError: Cannot read .*nope\.json: /);

    await writeFile(configPath, stringify({ state: { type: "json", path: join(rootPath, "s.json") }, vaults: [] }));
    const wrongStore = await run(["import", "state-json", join(rootPath, "nope.json")]);
    expect(wrongStore.code).toBe(1);
    expect(wrongStore.stderr).toContain('ConfigError: Importing needs the event log. Set state.type to "log"');
  }, 120_000);
});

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

describe("reading the event log from the CLI", () => {
  async function seeded() {
    const fixture = await createCliFixture();
    await fixture.json("project", "init", "demo");
    const created = await fixture.json<ChangeSet>(
      "change-set", "create", "--project", "demo", "--goal", "Page me",
    );
    for (let index = 1; index <= 6; index += 1) {
      await fixture.json("change-set", "event", created.id, "--message", `note ${index}`);
    }

    return { ...fixture, id: created.id };
  }

  it("shows the last events by default, and pages back with a cursor", async () => {
    const { id, json, run } = await seeded();

    const latest = await json<ChangeSet>("change-set", "show", id, "--last", "3");
    expect(latest.events.map((event) => event.message)).toEqual(["note 4", "note 5", "note 6"]);
    expect(latest.eventCount).toBe(7);
    expect(latest.eventsCursor).toEqual(expect.any(String));

    const older = await json<ChangeSet>(
      "change-set", "show", id, "--last", "3", "--cursor", latest.eventsCursor as string,
    );
    expect(older.events.map((event) => event.message)).toEqual(["note 1", "note 2", "note 3"]);

    const everything = await json<ChangeSet>("change-set", "show", id, "--all");
    expect(everything.events).toHaveLength(7);
    expect(everything.eventsCursor).toBeNull();

    const human = await run(["change-set", "show", id, "--last", "2"]);
    expect(human.stdout).toContain("  events: 7\n");
    expect(human.stdout).toContain("\nEvents (2 of 7)\n");
    expect(human.stdout).toMatch(/\[note\] note 6\nOlder events: --cursor \S+\n$/);

    expect(await run(["change-set", "show", id, "--last", "zero"])).toMatchObject({
      code: 1,
      stderr: "RuntimeError: Invalid --last: zero. Expected a positive whole number.\n",
    });
  }, 120_000);

  it("queries the log by change set, kind, text and writer", async () => {
    const { id, json, run } = await seeded();
    await json("change-set", "status", id, "executing");
    type Page = { entries: Array<{ entry: { kind: string; body: { text?: string } }; flags: string[] }>; cursor: string | null };

    const notes = await json<Page>("log", "query", "--change-set", id, "--kind", "note", "--limit", "4");
    expect(notes.entries.map((item) => item.entry.body.text)).toEqual(["note 1", "note 2", "note 3", "note 4"]);
    expect(notes.cursor).toEqual(expect.any(String));
    const rest = await json<Page>(
      "log", "query", "--change-set", id, "--kind", "note", "--limit", "4", "--cursor", notes.cursor as string,
    );
    expect(rest.entries.map((item) => item.entry.body.text)).toEqual(["note 5", "note 6"]);
    expect(rest.cursor).toBeNull();

    const last = await json<Page>("log", "query", "--last", "2");
    expect(last.entries.map((item) => item.entry.kind)).toEqual(["note", "status_changed"]);
    expect((await json<Page>("log", "query", "--text", "\"note 3\"")).entries).toHaveLength(1);
    expect((await json<Page>("log", "query", "--flagged", "off-lifecycle")).entries).toHaveLength(1);
    expect((await json<Page>("log", "query", "--host", "elsewhere")).entries).toEqual([]);
    expect((await json<Page>("log", "query", "--session", "tester", "--limit", "100")).entries).toHaveLength(9);

    const human = await run(["log", "query", "--flagged"]);
    expect(human.stdout).toMatch(
      /^\S+\t[0-9a-f]{20}\tcli:tester@alpha\tstatus_changed\tledger\/cs_\S+\/status\tStatus changed to executing {2}\(flagged: off-lifecycle\)\n$/,
    );
    expect((await run(["log", "query", "--host", "elsewhere"])).stdout).toBe("No entries found.\n");
  }, 120_000);

  it("rebuilds the index to the same answers after it is deleted", async () => {
    const { id, statePath, json, run } = await seeded();
    const before = await json<ChangeSet>("change-set", "show", id, "--all");

    for (const suffix of ["", "-wal", "-shm"]) {
      await rm(join(statePath, `index.sqlite${suffix}`), { force: true });
    }
    expect(await json<ChangeSet>("change-set", "show", id, "--all")).toEqual(before);

    const rebuilt = await run(["index", "rebuild"]);
    expect(rebuilt).toMatchObject({ code: 0, stdout: "Rebuilt index: 8 entries from 1 writers\n" });
    expect(await json<ChangeSet>("change-set", "show", id, "--all")).toEqual(before);
  }, 120_000);

  it("reports state, flags and unrecognized kinds in doctor", async () => {
    const { id, json, run, rootPath, statePath } = await seeded();
    await json("change-set", "status", id, "executing");
    const { state, vaultDir } = await buildLegacyState();
    tempDirs.push(vaultDir);
    const source = join(rootPath, "old-state.json");
    await writeFile(source, JSON.stringify(state));
    await run(["import", "state-json", source]);

    const report = await run(["doctor", "--state-json", source]);
    expect(report.code).toBe(0);
    expect(report.stdout).toContain(`State: log at ${statePath}\n`);
    expect(report.stdout).toContain("  writer: cli:tester@alpha\n");
    expect(report.stdout).toMatch(/ {2}flagged entries: \d+ \(.*off-lifecycle 2.*\)\n/);
    expect(report.stdout).toContain("  open conflicts: 0\n");
    expect(report.stdout).toMatch(/ {2}imported from alpha on \S+: 3 change sets, 16 events, 3 validations/);
    expect(report.stdout).toContain(
      "  state.json check: ok (change sets 3/3, events 16/16, validations 3/3)\n",
    );

    // A file the log was not imported from does not match.
    const other = structuredClone(state);
    const [first] = Object.values(other.changeSets);
    (first as { title: string }).title = "Edited after import";
    const edited = join(rootPath, "edited-state.json");
    await writeFile(edited, JSON.stringify(other));
    const mismatch = await run(["doctor", "--state-json", edited]);
    expect(mismatch.code).toBe(1);
    expect(mismatch.stdout).toContain("state.json check: MISMATCH");
    expect(mismatch.stdout).toMatch(/\n {4}cs_\S+: title\n/);
  }, 120_000);

  it("says so when a log command is run against a state.json store", async () => {
    const { rootPath, configPath, run } = await createCliFixture();
    await writeFile(configPath, stringify({ state: { type: "json", path: join(rootPath, "s.json") }, vaults: [] }));

    for (const args of [["log", "query"], ["index", "rebuild"]]) {
      const result = await run(args);
      expect(result.code).toBe(1);
      expect(result.stderr).toContain("ConfigError: This command needs the event log.");
    }
    const doctor = await run(["doctor"]);
    expect(doctor.code).toBe(0);
    expect(doctor.stdout).toContain("State: json at ");
    expect(doctor.stdout).toContain("warning: State is a state.json file.");
  }, 120_000);
});

import { execFile, spawn } from "node:child_process";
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
    const imported = await run(["import", "state-json", source]);
    expect(imported.code, imported.stdout + imported.stderr).toBe(0);

    const report = await run(["doctor", "--state-json", source]);
    expect(report.code, report.stdout + report.stderr).toBe(0);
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
      expect(result.stderr).toContain("ConfigError: This needs the event log.");
    }
    const doctor = await run(["doctor"]);
    expect(doctor.code).toBe(0);
    expect(doctor.stdout).toContain("State: json at ");
    expect(doctor.stdout).toContain("warning: State is a state.json file.");
  }, 120_000);
});

describe("writing through the CLI without shell quoting", () => {
  async function seeded() {
    const fixture = await createCliFixture();
    await fixture.json("project", "init", "demo");
    const created = await fixture.json<ChangeSet>(
      "change-set", "create", "--project", "demo", "--goal", "Take JSON",
    );
    const stdin = async <T>(args: string[], value: unknown): Promise<T> => {
      const result = await fixture.run([...args, "--json-stdin", "--json"], {
        stdin: JSON.stringify(value),
      });
      expect(result.stderr).toBe("");
      expect(result.code).toBe(0);

      return JSON.parse(result.stdout) as T;
    };

    return { ...fixture, id: created.id, stdin };
  }

  it("takes every mutating command's values as JSON on stdin", async () => {
    const { id, stdin, json } = await seeded();
    // Text no shell would pass through intact.
    const message = 'He said "it\'s $HOME\\n", then `rm -rf` on a new line:\nline two';

    const project = await stdin<ProjectManifest>(["project", "init"], {
      projectId: "from-stdin",
      name: 'Quoted "name"',
      riskProfile: "high",
    });
    expect(project).toMatchObject({ projectId: "from-stdin", name: 'Quoted "name"', riskProfile: "high" });

    const second = await stdin<ChangeSet>(["change-set", "create"], {
      projectId: "from-stdin",
      goal: message,
      title: "From stdin",
      riskLevel: "low",
      source: "daemon",
      branch: "feature-x",
      pr: "8912",
    });
    expect(second).toMatchObject({
      goal: message,
      source: "daemon",
      riskLevel: "low",
      links: { branch: "feature-x", pr: "8912" },
    });

    await stdin(["change-set", "status", id], { status: "planning" });
    await stdin(["change-set", "event", id], {
      message,
      type: "decision",
      data: { nested: { "weird key": [1, "two", null] } },
      cause: { actionTs: "2026-01-02T03:04:05.000Z", toolCall: "toolu_1" },
    });
    await stdin(["change-set", "plan", "add", id], { item: 'Item with "quotes"' });
    await stdin(["change-set", "file", "add", id], { path: "src/with space/$file.ts" });
    await stdin(["change-set", "validation", "add", id], {
      kind: "playwright_e2e",
      verdict: "failed",
      runnerExit: 0,
      summary: "2 of 40 failed",
      reason: "Assertions failed though the runner exited 0",
      executedBy: "ci",
      evidenceUri: "file:///tmp/report.html",
    });
    const closed = await stdin<ChangeSet>(["change-set", "close", id], { summary: message });

    expect(closed).toMatchObject({
      status: "closed",
      reviewSummary: message,
      plan: ['Item with "quotes"'],
      filesChanged: ["src/with space/$file.ts"],
      testsRun: [{ kind: "playwright_e2e", verdict: "failed", runnerExit: 0, executedBy: "ci" }],
    });
    const decision = closed.events.find((event) => event.type === "decision");
    expect(decision).toMatchObject({
      message,
      timestamp: "2026-01-02T03:04:05.000Z",
      data: { nested: { "weird key": [1, "two", null] } },
    });

    // The entry records how it arrived, and the caller's cause is kept.
    type Page = { entries: Array<{ entry: { cause: Record<string, unknown> } }> };
    const page = await json<Page>("log", "query", "--change-set", id, "--kind", "decision");
    expect(page.entries[0]?.entry.cause).toMatchObject({ via: "cli-stdin", toolCall: "toolu_1" });
  }, 120_000);

  it("is a no-op when a write is retried with its idempotency key", async () => {
    const { id, stdin } = await seeded();
    const write = { message: "once", idemKey: "tool-call-1" };

    await stdin(["change-set", "event", id], write);
    const again = await stdin<ChangeSet>(["change-set", "event", id], write);

    expect(again.eventCount).toBe(2);
  }, 120_000);

  it("accepts kinds, statuses and validation kinds it has never heard of", async () => {
    const { id, run, json } = await seeded();

    const event = await run(["change-set", "event", id, "--message", "What happened", "--type", "postmortem"]);
    expect(event).toMatchObject({
      code: 0,
      stderr: "",
      stdout: `Updated change set: ${id} (status: created)\nRecorded and flagged: unknown-kind\n`,
    });
    const status = await run(["change-set", "status", id, "blocked_on_review"]);
    expect(status.stdout).toBe(
      `Updated change set: ${id} (status: blocked_on_review)\nRecorded and flagged: off-lifecycle\n`,
    );
    const validated = await json<ChangeSet>(
      "change-set", "validation", "add", id, "--kind", "mutation_score", "--verdict", "inconclusive",
      "--summary", "62% killed", "--runner-exit", "3",
    );
    expect(validated.testsRun[0]).toMatchObject({
      kind: "mutation_score",
      verdict: "inconclusive",
      runnerExit: 3,
    });

    // Risk is still a closed set, and required values are still required.
    expect(await run(["change-set", "create", "--project", "demo", "--goal", "x", "--risk", "extreme"])).toMatchObject({
      code: 1,
      stderr: "RuntimeError: Invalid risk level: extreme. Expected one of: low, medium, high.\n",
    });
    expect(await run(["change-set", "event", id])).toMatchObject({
      code: 1,
      stderr: "error: required option '--message <message>' not specified\n",
    });
    expect(await run(["change-set", "status", id])).toMatchObject({
      code: 1,
      stderr: "error: required option '<status>' not specified\n",
    });
  }, 120_000);

  it("rejects stdin that is not one JSON object", async () => {
    const { id, run } = await seeded();

    for (const stdin of ["", "not json", "[1, 2]"]) {
      const result = await run(["change-set", "event", id, "--json-stdin"], { stdin });
      expect(result.code).toBe(1);
      expect(result.stderr).toMatch(/^RuntimeError: --json-stdin /);
    }
    const wrongType = await run(["change-set", "event", id, "--json-stdin"], {
      stdin: JSON.stringify({ message: 42 }),
    });
    expect(wrongType.stderr).toBe('RuntimeError: "message" in --json-stdin must be a string.\n');
  }, 120_000);

  it("appends an arbitrary entry given on stdin", async () => {
    const { id, run } = await seeded();
    const entry = {
      target: `ledger/${id}/events`,
      kind: "force_push",
      body: { text: "Force-pushed feature-x", data: { from: "abc", to: "def" } },
      cause: { actionTs: "2026-01-01T00:00:00.000Z", branch: "feature-x" },
      idemKey: "hook-1",
    };

    const first = await run(["log", "emit"], { stdin: JSON.stringify(entry) });
    expect(first.stdout).toMatch(
      new RegExp(`^Appended [0-9a-f]{20} to ledger/${id}/events \\(seq \\d+\\)\\nRecorded and flagged: unknown-kind\\n$`),
    );
    const again = await run(["log", "emit"], { stdin: JSON.stringify(entry) });
    expect(again.stdout).toMatch(/^Already written: [0-9a-f]{20}\n/);

    const bad = await run(["log", "emit"], { stdin: JSON.stringify({ kind: "note" }) });
    expect(bad).toMatchObject({ code: 1, stderr: 'RuntimeError: "target" must be a non-empty string.\n' });
  }, 120_000);

  it("counts text that a shell argument mangled, and only that", async () => {
    const { id, run, stdin } = await seeded();
    await run(["change-set", "event", id, "--message", "line one\\nline two"]);
    await run(["change-set", "event", id, "--message", "cost was $TOTAL"]);
    await run(["change-set", "event", id, "--message", "clean text"]);
    // The same characters sent as JSON are what the caller meant.
    await stdin(["change-set", "event", id], { message: "literal \\n and $TOTAL on purpose" });

    const report = await run(["doctor"]);

    expect(report.stdout).toContain("  shell-damaged text: 2\n");
    expect(report.stdout).toContain(
      "warning: 2 entries written through shell arguments contain a literal \\n, an unexpanded $VAR, " +
        "or unbalanced quotes. Pass text with --json-stdin or over MCP, where no shell touches it.\n",
    );
  }, 120_000);
});

describe("leases from the CLI", () => {
  it("claims, lists, refuses, transfers and releases", async () => {
    const { run } = await createCliFixture();
    const asOther = { env: { ENGZERO_SESSION: "other" } };

    expect((await run(["who"])).stdout).toBe("No live leases.\n");

    const claimed = await run(["lease", "claim", "branch/feature-x", "--ttl", "30"]);
    expect(claimed.code).toBe(0);
    expect(claimed.stdout).toMatch(/^Holding branch\/feature-x until \S+\n$/);
    expect((await run(["who"])).stdout).toMatch(
      /^branch\/feature-x\tcli:tester@alpha\tuntil \S+\theartbeat \S+\n$/,
    );

    // A second session is refused with the holder shown, and a non-zero exit.
    const refused = await run(["lease", "claim", "branch/feature-x"], asOther);
    expect(refused.code).toBe(1);
    expect(refused.stdout).toMatch(
      /^Not holding branch\/feature-x: held by cli:tester@alpha until \S+ \(lease-held\)\n$/,
    );
    const refusedJson = JSON.parse(
      (await run(["lease", "claim", "branch/feature-x", "--json"], asOther)).stdout,
    ) as { held: boolean; holder: string };
    expect(refusedJson).toMatchObject({ held: false, holder: "cli:tester@alpha" });

    expect((await run(["lease", "heartbeat", "branch/feature-x"])).code).toBe(0);
    const handed = await run(["lease", "transfer", "branch/feature-x", "cli:other@alpha"]);
    expect(handed.stdout).toMatch(/^Transferred branch\/feature-x to cli:other@alpha until \S+\n$/);
    expect((await run(["lease", "heartbeat", "branch/feature-x"])).code).toBe(1);

    expect(await run(["lease", "release", "branch/feature-x"], asOther)).toMatchObject({
      code: 0,
      stdout: "Released branch/feature-x\n",
    });
    expect((await run(["who"])).stdout).toBe("No live leases.\n");
    expect(await run(["lease", "claim", "x", "--ttl", "never"])).toMatchObject({
      code: 1,
      stderr: "RuntimeError: Invalid --ttl: never. Expected a number of minutes above zero.\n",
    });
  }, 120_000);
});

describe("compaction and sync from the CLI", () => {
  it("snapshots, reports status, and keeps serving the same change set", async () => {
    const { statePath, run, json } = await createCliFixture();
    await json("project", "init", "demo");
    const created = await json<ChangeSet>("change-set", "create", "--project", "demo", "--goal", "Compact");
    await json("change-set", "event", created.id, "--message", "before the snapshot");
    const before = await json<ChangeSet>("change-set", "show", created.id, "--all");

    expect((await run(["sync", "status"])).stdout).toMatch(
      /^Snapshot: none\nWriters: 1 \(0 behind\)\nOpen conflicts: 0\n$/,
    );

    const compacted = await run(["compact"]);
    expect(compacted.code).toBe(0);
    expect(compacted.stdout).toMatch(
      /^Snapshot [0-9a-f]{20} at clock \d+: 3 entries covered, 3 kept as history\nSegments deleted: 0\n$/,
    );
    expect((await run(["compact"])).stdout).toBe("Nothing new to snapshot.\nSegments deleted: 0\n");
    expect(await readdir(join(statePath, "log", "__snapshot__"))).toHaveLength(1);

    // With no retention, everything but each writer's newest segment goes.
    const pruned = JSON.parse((await run(["compact", "--retention-days", "0", "--json"])).stdout) as {
      prunedSegments: number;
    };
    expect(pruned.prunedSegments).toBeGreaterThan(0);
    const logDir = join(statePath, "log");
    const writers = (await readdir(logDir)).filter((name) => name !== "__snapshot__");
    expect(writers).toHaveLength(1);
    expect(await readdir(join(logDir, writers[0]))).toEqual(["00000003.ndjson"]);

    expect(await json<ChangeSet>("change-set", "show", created.id, "--all")).toEqual(before);
    for (const suffix of ["", "-wal", "-shm"]) {
      await rm(join(statePath, `index.sqlite${suffix}`), { force: true });
    }
    expect(await json<ChangeSet>("change-set", "show", created.id, "--all")).toEqual(before);

    expect((await run(["sync", "status"])).stdout).toMatch(
      /^Snapshot: [0-9a-f]{20} at clock \d+, taken \S+\nWriters: \d+ \(0 behind\)\nOpen conflicts: 0\n$/,
    );
    expect((await run(["sync"])).stdout).toBe("Synced: 0 new entries\n");
    expect(await run(["compact", "--retention-days", "soon"])).toMatchObject({
      code: 1,
      stderr: "RuntimeError: Invalid --retention-days: soon. Expected a number of days.\n",
    });
  }, 120_000);
});

describe("engzero sync watch", () => {
  it("stays running, reports what arrives, and stops cleanly on a signal", async () => {
    const { configPath, json } = await createCliFixture();
    await json("project", "init", "demo");
    const created = await json<ChangeSet>("change-set", "create", "--project", "demo", "--goal", "Watched");

    const child = spawn(
      process.execPath,
      ["--import", "tsx", cliPath, "sync", "watch", "--interval", "0.05"],
      {
        cwd: projectRoot,
        env: {
          ...process.env,
          ENGZERO_CONFIG: configPath,
          ENGZERO_CLIENT: "daemon:sync",
          ENGZERO_SESSION: "watcher",
          ENGZERO_HOST: "alpha",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    await expect
      .poll(() => stdout, { timeout: 20_000 })
      .toContain("Watching the log as daemon:sync:watcher@alpha. Press Ctrl-C to stop.\n");

    const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
    try {
      await json("change-set", "event", created.id, "--message", "seen by the watcher");
      await expect.poll(() => stdout, { timeout: 3000 }).toContain("Synced: 1 new entry");
    } finally {
      child.kill("SIGTERM");
      expect(await exited).toBe(0);
    }
  }, 120_000);
});

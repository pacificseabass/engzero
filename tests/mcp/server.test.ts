import { spawn } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stringify } from "yaml";

import { loadConfig } from "../../src/config/loadConfig.js";
import type { ChangeSet } from "../../src/consumers/ledger/ledgerTypes.js";
import { toolError } from "../../src/mcp/errors.js";
import { createMcpServer } from "../../src/mcp/server.js";
import { createRuntime } from "../../src/runtime/createRuntime.js";
import { type Engzero, wrapRuntime } from "../../src/sdk/index.js";
import {
  ChangeSetNotFoundError,
  ConfigError,
  InvalidProjectId,
  InvalidStateError,
  MarkdownWriteError,
  ProjectAlreadyExistsError,
  ProjectNotFoundError,
  RuntimeError,
  VaultPermissionError,
  WriterCollisionError,
} from "../../src/util/errors.js";

const require = createRequire(import.meta.url);
const projectRoot = fileURLToPath(new URL("../../", import.meta.url));
const tsxCli = require.resolve("tsx/cli");
const cliPath = join(projectRoot, "src", "cli", "index.ts");
const tempDirs: string[] = [];
const cleanups: Array<() => Promise<unknown>> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup().catch(() => undefined);
  }
  await Promise.all(tempDirs.map((path) => rm(path, { recursive: true, force: true })));
  tempDirs.length = 0;
});

async function writeConfig(extra: Record<string, unknown> = {}) {
  const rootPath = await mkdtemp(join(tmpdir(), "engzero-mcp-"));
  tempDirs.push(rootPath);
  const configPath = join(rootPath, "config.yaml");
  const vaultPath = join(rootPath, "vault");
  await writeFile(
    configPath,
    stringify({
      state: { type: "log", path: join(rootPath, "state") },
      vaults: [
        { id: "agent", label: "Agent Vault", root_path: vaultPath, capabilities: ["read", "write", "append"] },
      ],
      projects: { default_project_id: "demo" },
      ...extra,
    }),
  );

  return { rootPath, configPath, vaultPath };
}

type Structured = Record<string, unknown>;

/** A server and a client joined in memory, over a real log on disk. */
async function connected(extra: Record<string, unknown> = {}) {
  const paths = await writeConfig(extra);
  const config = await loadConfig({ path: paths.configPath });
  const ez: Engzero = wrapRuntime(
    createRuntime(config, { writer: { client: "claude", session: "s1", host: "alpha", env: {} } }),
  );
  const server = createMcpServer(ez, config);
  const client = new Client({ name: "test-client", version: "1.0.0" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  await client.connect(clientSide);
  cleanups.push(() => client.close(), () => server.close(), () => ez.close());

  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    const [first] = result.content as Array<{ type: string; text?: string }>;

    return {
      isError: result.isError === true,
      text: first?.text ?? "",
      data: (result.structuredContent ?? {}) as Structured,
    };
  };

  /** A second session over the same log, as another agent would be. */
  const otherSession = (session: string, clientName = "codex") => {
    const other = wrapRuntime(
      createRuntime(config, { writer: { client: clientName, session, host: "alpha", env: {} } }),
    );
    cleanups.push(() => other.close());

    return other;
  };

  return { ...paths, config, ez, client, call, otherSession };
}

describe("MCP server tools", () => {
  it("reports a catch-up failure before performing a tool write", async () => {
    const { ez, call } = await connected();
    vi.spyOn(ez, "sync").mockRejectedValueOnce(new RuntimeError("Catch-up failed", "sync-failed"));
    const result = await call("log_emit", { target: "notes/a", kind: "note" });
    expect(result.isError).toBe(true);
    expect(result.text).toContain("sync-failed");
    expect((await ez.query({ target: "notes/a", limit: 1 })).entries).toHaveLength(0);
  });

  it("lists a tool for every operation, with read-only ones marked", async () => {
    const { client } = await connected();
    const { tools } = await client.listTools();
    const byName = new Map(tools.map((tool) => [tool.name, tool]));

    expect([...byName.keys()].sort()).toEqual([
      "change_set_add_event",
      "change_set_add_file_changed",
      "change_set_add_plan_item",
      "change_set_add_validation",
      "change_set_close",
      "change_set_create",
      "change_set_list",
      "change_set_set_status",
      "change_set_show",
      "config_show",
      "lease_claim",
      "lease_heartbeat",
      "lease_release",
      "lease_transfer",
      "lease_who",
      "log_emit",
      "log_history",
      "log_query",
      "log_read",
      "log_revert",
      "project_init",
      "project_list",
      "project_show",
      "vault_check",
      "vault_list",
    ]);
    for (const name of ["project_list", "project_show", "change_set_list", "change_set_show", "vault_list", "config_show", "log_query", "log_read", "log_history", "lease_who"]) {
      expect(byName.get(name)?.annotations?.readOnlyHint, name).toBe(true);
    }
    // The vault check writes a probe file, so it is not read-only.
    expect(byName.get("vault_check")?.annotations?.readOnlyHint).toBe(false);
    expect(byName.get("change_set_add_event")?.annotations?.readOnlyHint).toBe(false);
    expect(byName.get("change_set_add_event")?.inputSchema.required).toEqual(["id", "message"]);
  });

  it("runs the change-set workflow and returns structured content beside a summary", async () => {
    const { call, vaultPath } = await connected();

    const project = await call("project_init", { projectId: "demo", name: "Demo" });
    expect(project).toMatchObject({
      isError: false,
      text: "Created project: demo\nManifest note: 04-Projects/demo/ProjectManifest.md (vault: agent)",
      data: { project: { projectId: "demo", name: "Demo" } },
    });
    expect((await call("project_list")).data).toMatchObject({ projects: [{ projectId: "demo" }] });
    expect((await call("project_show", { projectId: "demo" })).data).toMatchObject({
      project: { projectId: "demo" },
    });

    // The project defaults to the configured one and the source to mcp.
    const created = await call("change_set_create", {
      goal: "Journal over MCP",
      branch: "feature-x",
      pr: "8912",
    });
    const changeSet = created.data.changeSet as ChangeSet;
    expect(created.isError).toBe(false);
    expect(changeSet).toMatchObject({
      projectId: "demo",
      source: "mcp",
      status: "created",
      links: { branch: "feature-x", pr: "8912" },
    });
    const id = changeSet.id;

    await call("change_set_set_status", { id, status: "planning" });
    const message = 'He said "it\'s $HOME\\n" and then:\nline two with `backticks`';
    await call("change_set_add_event", {
      id,
      message,
      type: "decision",
      data: { options: ["a", "b"], chosen: "a" },
      actionTs: "2026-01-02T03:04:05.000Z",
    });
    await call("change_set_add_plan_item", { id, item: "Write the server" });
    await call("change_set_add_file_changed", { id, path: "src/mcp/server.ts" });
    await call("change_set_add_validation", {
      id,
      kind: "test",
      verdict: "failed",
      runnerExit: 0,
      summary: "2 of 40 failed",
      reason: "Runner exited 0 anyway",
    });
    const closed = await call("change_set_close", { id, summary: "Done over MCP" });

    expect(closed.text).toBe(`Updated change set: ${id} (status: closed)`);
    expect(closed.data).toMatchObject({
      flags: [],
      changeSet: {
        status: "closed",
        reviewSummary: "Done over MCP",
        plan: ["Write the server"],
        filesChanged: ["src/mcp/server.ts"],
        testsRun: [{ kind: "test", verdict: "failed", runnerExit: 0 }],
        eventCount: 7,
      },
    });
    const decision = (closed.data.changeSet as ChangeSet).events.find(
      (event) => event.type === "decision",
    );
    expect(decision).toMatchObject({
      message,
      timestamp: "2026-01-02T03:04:05.000Z",
      data: { options: ["a", "b"], chosen: "a" },
      writer: "claude:s1@alpha",
    });
    await expect(
      readFile(join(vaultPath, (closed.data.changeSet as ChangeSet).obsidianPath), "utf8"),
    ).resolves.toContain("line two with `backticks`");

    expect((await call("change_set_list", { branch: "feature-x" })).data).toMatchObject({
      changeSets: [{ id }],
    });
    const shown = await call("change_set_show", { id, last: 2 });
    const page = shown.data.changeSet as ChangeSet;
    expect(page.events).toHaveLength(2);
    const older = await call("change_set_show", { id, last: 2, cursor: page.eventsCursor });
    expect((older.data.changeSet as ChangeSet).events).toHaveLength(2);
    expect((older.data.changeSet as ChangeSet).events[1]?.type).toBe("file_changed");
  });

  it("returns a flag, not an error, for a transition outside the lifecycle", async () => {
    const { call } = await connected();
    await call("project_init", { projectId: "demo" });
    const id = ((await call("change_set_create", { goal: "Daemon work" })).data.changeSet as ChangeSet).id;

    const moved = await call("change_set_set_status", { id, status: "executing" });

    expect(moved.isError).toBe(false);
    expect(moved.text).toBe(
      `Updated change set: ${id} (status: executing)\nRecorded and flagged: off-lifecycle`,
    );
    expect(moved.data).toMatchObject({ flags: ["off-lifecycle"], changeSet: { status: "executing" } });

    const odd = await call("change_set_add_event", { id, message: "x", type: "postmortem" });
    expect(odd.data.flags).toEqual(["unknown-kind"]);
  });

  it("makes a retried call a no-op when it carries the same idempotency key", async () => {
    const { call } = await connected();
    await call("project_init", { projectId: "demo" });
    const id = ((await call("change_set_create", { goal: "Retry" })).data.changeSet as ChangeSet).id;
    const args = { id, message: "once", idemKey: "toolu_01" };

    await call("change_set_add_event", args);
    const again = await call("change_set_add_event", args);

    expect((again.data.changeSet as ChangeSet).eventCount).toBe(2);
  });

  it("serves parallel tool calls without losing a write", async () => {
    const { call } = await connected();
    await call("project_init", { projectId: "demo" });
    const id = ((await call("change_set_create", { goal: "Parallel" })).data.changeSet as ChangeSet).id;

    await Promise.all(
      Array.from({ length: 12 }, (_, index) =>
        call("change_set_add_event", { id, message: `note ${index}` }),
      ),
    );

    expect(((await call("change_set_show", { id })).data.changeSet as ChangeSet).eventCount).toBe(13);
  });

  it("queries, reads, emits to and reverts in the log", async () => {
    const { call } = await connected();
    await call("project_init", { projectId: "demo" });
    const id = ((await call("change_set_create", { goal: "Log tools", branch: "feature-x" })).data.changeSet as ChangeSet).id;
    await call("change_set_set_status", { id, status: "planning" });
    await call("change_set_add_event", { id, message: "use the blue widget", type: "decision" });

    type Page = { entries: Array<{ entry: { id: string; kind: string; target: string } }>; cursor: string | null };
    const decisions = (await call("log_query", { changeSetId: id, kinds: ["decision"] })).data as Page;
    expect(decisions.entries).toHaveLength(1);
    expect(((await call("log_query", { text: "widget" })).data as Page).entries).toHaveLength(1);
    const last = (await call("log_query", { last: 2 })).data as Page;
    expect(last.entries.map((item) => item.entry.kind)).toEqual(["status_changed", "decision"]);
    expect(((await call("log_query", { branch: "feature-x" })).data as Page).entries.length).toBeGreaterThan(0);

    const status = `ledger/${id}/status`;
    const read = await call("log_read", { target: status });
    expect(read.data).toMatchObject({ state: { status: "planning" } });
    const head = (read.data.head as { entryId: string }).entryId;
    expect(((await call("log_history", { target: status })).data as Page).entries[0]?.entry.id).toBe(head);

    const reverted = await call("log_revert", { entryId: head });
    expect(reverted.isError).toBe(false);
    expect((await call("log_read", { target: status })).data).toMatchObject({ state: { status: "created" } });

    const emitted = await call("log_emit", {
      target: `ledger/${id}/events`,
      kind: "force_push",
      body: { text: "Force-pushed", data: { from: "abc" } },
      idemKey: "hook-1",
    });
    expect(emitted.data).toMatchObject({
      duplicate: false,
      entry: { kind: "force_push", cause: { via: "mcp" } },
      flags: [{ reason: "unknown-kind" }],
    });
    expect((await call("log_emit", { target: `ledger/${id}/events`, kind: "force_push", idemKey: "hook-1" })).data).toMatchObject({
      duplicate: true,
    });
  });

  it("claims, lists, transfers and releases leases, and shows the holder when refused", async () => {
    const { call, otherSession } = await connected();
    const resource = "branch/feature-x";

    const claimed = await call("lease_claim", { resource, ttlMinutes: 5 });
    expect(claimed.isError).toBe(false);
    expect(claimed.data).toMatchObject({ held: true, resource, holder: "claude:s1@alpha", flags: [] });
    expect(claimed.text).toMatch(/^Holding branch\/feature-x until /);
    expect((await call("lease_who")).data).toMatchObject({
      leases: [{ resource, holder: "claude:s1@alpha" }],
    });

    // Another session asking for the same resource is told who has it. That
    // is an answer to act on, not an error.
    const other = otherSession("s2");
    const refused = await other.claim(resource);
    expect(refused).toMatchObject({
      held: false,
      holder: "claude:s1@alpha",
      flags: ["lease-held"],
    });

    expect((await call("lease_heartbeat", { resource })).data).toMatchObject({ held: true });
    const handed = await call("lease_transfer", { resource, to: "codex:s2@alpha" });
    expect(handed.data).toMatchObject({ held: false, holder: "codex:s2@alpha" });
    expect(handed.isError).toBe(false);
    // No longer the holder, so a heartbeat from here is refused and says why.
    expect((await call("lease_heartbeat", { resource })).data).toMatchObject({
      held: false,
      holder: "codex:s2@alpha",
      flags: ["not-holder"],
    });

    expect(await other.release(resource)).toMatchObject({ held: false, holder: null, flags: [] });
    expect((await call("lease_who")).text).toBe("No live leases.");
  });

  it("flags a write to a change set another session holds", async () => {
    const { call, otherSession } = await connected();
    await call("project_init", { projectId: "demo" });
    const id = ((await call("change_set_create", { goal: "Contested" })).data.changeSet as ChangeSet).id;
    const other = otherSession("s2");
    await other.claim(`cs/${id}`);

    const written = await call("change_set_add_event", { id, message: "writing anyway" });

    expect(written.isError).toBe(false);
    expect(written.data.flags).toEqual(["writes-to-held-resource"]);
    // The holder's own writes are not flagged.
    const mine = await other.changeSets.appendEvent(id, { type: "note", message: "mine" });
    expect(mine.events.at(-1)?.flags).toBeUndefined();
  });

  it("reports vaults and configuration", async () => {
    const { call, vaultPath, rootPath } = await connected();

    expect((await call("vault_list")).data).toMatchObject({ vaults: [{ id: "agent", rootPath: vaultPath }] });
    expect((await call("config_show")).data).toMatchObject({
      config: { state: { type: "log", path: join(rootPath, "state") } },
    });
    const check = await call("vault_check");
    expect(check.isError).toBe(false);
    expect(check.data.results).toHaveLength(1);
  });

  it("returns domain errors as tool errors that keep their name and code", async () => {
    const { call } = await connected({ projects: {} });

    expect(await call("project_show", { projectId: "missing" })).toMatchObject({
      isError: true,
      text: "ProjectNotFoundError (project-not-found): Project not found: missing",
      data: { error: { name: "ProjectNotFoundError", code: "project-not-found" } },
    });
    expect(await call("change_set_show", { id: "cs_missing" })).toMatchObject({
      isError: true,
      text: "ChangeSetNotFoundError (change-set-not-found): Change set not found: cs_missing",
    });
    expect((await call("change_set_create", { goal: "No project" })).text).toBe(
      "RuntimeError (project-required): No projectId given and no default project is configured.",
    );
    expect((await call("change_set_add_event", { id: "cs_missing", message: "x" })).text).toMatch(
      /^ChangeSetNotFoundError \(change-set-not-found\)/,
    );
    await call("project_init", { projectId: "demo" });
    expect((await call("project_init", { projectId: "demo" })).text).toBe(
      "ProjectAlreadyExistsError (project-already-exists): Project already exists: demo",
    );
    expect((await call("log_revert", { entryId: "0".repeat(20) })).text).toMatch(
      /^RuntimeError \(entry-not-found\)/,
    );
  });

  it("rejects arguments that do not match a tool's schema", async () => {
    const { call } = await connected();

    const result = await call("change_set_add_event", { id: "cs_x" });

    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/message/);
  });
});

describe("toolError", () => {
  it.each([
    [new RuntimeError("m", "some-code"), "RuntimeError (some-code): m"],
    [new ConfigError("m"), "ConfigError (config-error): m"],
    [new VaultPermissionError("m"), "VaultPermissionError (vault-permission-error): m"],
    [new ProjectNotFoundError("m"), "ProjectNotFoundError (project-not-found): m"],
    [new ChangeSetNotFoundError("m"), "ChangeSetNotFoundError (change-set-not-found): m"],
    [new MarkdownWriteError("m"), "MarkdownWriteError (markdown-write-error): m"],
    [new InvalidStateError("m"), "InvalidStateError (invalid-state): m"],
    [new InvalidProjectId("m"), "InvalidProjectId (invalid-project-id): m"],
    [new ProjectAlreadyExistsError("demo"), "ProjectAlreadyExistsError (project-already-exists): Project already exists: demo"],
    [new WriterCollisionError("w", "m"), "WriterCollisionError (writer-collision): m"],
  ])("keeps the code of %o", (error, text) => {
    const result = toolError(error);

    expect(result.isError).toBe(true);
    expect(result.content).toEqual([{ type: "text", text }]);
    expect(result.structuredContent).toMatchObject({ error: { code: error.code, name: error.name } });
  });

  it("hides the detail of an unexpected error and logs it to stderr", () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});

    const result = toolError(new TypeError("secret internal detail"));

    expect(result.content).toEqual([
      { type: "text", text: "Internal error. See the server's stderr for details." },
    ]);
    expect(String(logged.mock.calls[0]?.[0])).toContain("secret internal detail");
  });
});

describe("engzero mcp serve", () => {
  it("serves over stdio end to end, and the note lands in the vault", async () => {
    const { configPath, vaultPath } = await writeConfig();
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [tsxCli, cliPath, "mcp", "serve"],
      env: {
        ...(process.env as Record<string, string>),
        ENGZERO_CONFIG: configPath,
        ENGZERO_CLIENT: "claude",
        ENGZERO_SESSION: "e2e",
        ENGZERO_HOST: "alpha",
      },
      stderr: "pipe",
    });
    const client = new Client({ name: "e2e", version: "1.0.0" });
    await client.connect(transport);
    cleanups.push(() => client.close());

    expect((await client.listTools()).tools.length).toBeGreaterThanOrEqual(20);
    await client.callTool({ name: "project_init", arguments: { projectId: "demo" } });
    const created = await client.callTool({
      name: "change_set_create",
      arguments: { goal: "End to end" },
    });
    const changeSet = (created.structuredContent as { changeSet: ChangeSet }).changeSet;

    expect(changeSet.events[0]?.writer).toBe("claude:e2e@alpha");
    await expect(readFile(join(vaultPath, changeSet.obsidianPath), "utf8")).resolves.toContain(
      "# Change Set: End to end",
    );
  }, 60_000);

  it("writes only JSON-RPC to stdout and closes its segment when stdin ends", async () => {
    const { rootPath, configPath } = await writeConfig();
    const child = spawn(process.execPath, [tsxCli, cliPath, "mcp", "serve"], {
      env: {
        ...process.env,
        ENGZERO_CONFIG: configPath,
        ENGZERO_CLIENT: "claude",
        ENGZERO_SESSION: "raw",
        ENGZERO_HOST: "alpha",
      },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    const send = (message: unknown) => child.stdin.write(`${JSON.stringify(message)}\n`);
    const waitFor = async (id: number) => {
      await expect
        .poll(() => stdout.split("\n").some((line) => line.includes(`"id":${id}`)), { timeout: 20_000 })
        .toBe(true);
    };

    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "raw", version: "1" } },
    });
    await waitFor(1);
    send({ jsonrpc: "2.0", method: "notifications/initialized" });
    send({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "project_init", arguments: { projectId: "demo" } } });
    await waitFor(2);

    const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
    child.stdin.end();
    expect(await exited).toBe(0);

    const lines = stdout.split("\n").filter((line) => line.length > 0);
    expect(lines.length).toBeGreaterThanOrEqual(2);
    for (const line of lines) {
      expect(JSON.parse(line)).toMatchObject({ jsonrpc: "2.0" });
    }
    const writerDir = join(rootPath, "state", "log", "claude~raw@alpha");
    expect(await readdir(writerDir)).toEqual(["00000001.ndjson"]);
  }, 60_000);

  it("fails fast with a readable message when there is no config", async () => {
    const child = spawn(process.execPath, [tsxCli, cliPath, "mcp", "serve"], {
      env: { ...process.env, ENGZERO_CONFIG: join(tmpdir(), "engzero-no-such-config.yaml") },
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stderr = "";
    let stdout = "";
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));

    const code = await new Promise<number | null>((resolve) => child.once("exit", resolve));

    expect(code).toBe(1);
    expect(stdout).toBe("");
    expect(stderr).toMatch(/^ConfigError: Failed to read config at .*engzero-no-such-config\.yaml/);
  }, 60_000);
});

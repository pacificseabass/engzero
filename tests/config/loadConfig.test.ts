import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";

import { afterEach, describe, expect, it } from "vitest";

import { DEFAULT_CONFIG_ENV_VAR } from "../../src/config/defaultConfig.js";
import { loadConfig } from "../../src/config/loadConfig.js";
import { ConfigError } from "../../src/util/errors.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.map((path) => rm(path, { recursive: true, force: true })),
  );
  tempDirs.length = 0;
});

describe("loadConfig", () => {
  it("loads YAML config and normalizes paths and field names", async () => {
    const homeDir = await createTempDir();
    const configPath = join(homeDir, "config.yaml");

    await writeFile(
      configPath,
      [
        "agent:",
        '  name: "engzero"',
        '  timezone: "America/Los_Angeles"',
        "state:",
        '  type: "json"',
        '  path: "~/.local/share/engzero/state.json"',
        "vaults:",
        '  - id: "agent"',
        '    label: "engzero Agent Vault"',
        '    root_path: "~/Obsidian/agent-vault"',
        "    capabilities:",
        "      - read",
        "      - write",
        "      - append",
        "projects:",
        '  default_project_id: "agent-runtime"',
        "",
      ].join("\n"),
      "utf8",
    );

    await expect(loadConfig({ path: configPath, homeDir })).resolves.toEqual({
      agent: {
        name: "engzero",
        timezone: "America/Los_Angeles",
      },
      state: {
        type: "json",
        path: join(homeDir, ".local", "share", "engzero", "state.json"),
      },
      vaults: [
        {
          id: "agent",
          label: "engzero Agent Vault",
          rootPath: join(homeDir, "Obsidian", "agent-vault"),
          capabilities: ["read", "write", "append"],
        },
      ],
      projects: {
        defaultProjectId: "agent-runtime",
      },
    });
  });

  it("uses ENGZERO_CONFIG when no explicit path is provided", async () => {
    const homeDir = await createTempDir();
    const configPath = join(homeDir, "custom.yaml");

    await writeFile(configPath, "vaults: []\n", "utf8");

    const config = await loadConfig({
      env: {
        [DEFAULT_CONFIG_ENV_VAR]: configPath,
      },
      homeDir,
    });

    expect(config.agent.name).toBe("engzero");
    expect(config.state.path).toBe(
      join(homeDir, ".local", "share", "engzero", "state.json"),
    );
  });

  it("uses the default config path when no path or env override is provided", async () => {
    const homeDir = await createTempDir();
    const defaultConfigPath = join(homeDir, ".config", "engzero", "config.yaml");

    await mkdir(dirname(defaultConfigPath), { recursive: true });
    await writeFile(defaultConfigPath, "vaults: []\n", "utf8");

    const config = await loadConfig({
      env: {},
      homeDir,
    });

    expect(config.vaults).toEqual([]);
  });

  it("rejects duplicate vault ids", async () => {
    const homeDir = await createTempDir();
    const configPath = join(homeDir, "config.yaml");

    await writeFile(
      configPath,
      [
        "vaults:",
        "  - id: agent",
        "    label: Agent",
        "    root_path: ~/agent",
        "    capabilities: [read]",
        "  - id: agent",
        "    label: Duplicate",
        "    root_path: ~/duplicate",
        "    capabilities: [read]",
        "",
      ].join("\n"),
      "utf8",
    );

    await expect(loadConfig({ path: configPath, homeDir })).rejects.toThrow(
      'Duplicate vault id "agent".',
    );
  });

  it("rejects unsupported state stores", async () => {
    const homeDir = await createTempDir();
    const configPath = join(homeDir, "config.yaml");

    await writeFile(
      configPath,
      "state:\n  type: sqlite\nvaults: []\n",
      "utf8",
    );

    await expect(loadConfig({ path: configPath, homeDir })).rejects.toThrow(
      'Unsupported state.type "sqlite".',
    );
  });

  it("accepts the event log as a state store, with a directory for its path", async () => {
    const homeDir = await createTempDir();
    const configPath = join(homeDir, "config.yaml");

    await writeFile(configPath, "state:\n  type: log\nvaults: []\n", "utf8");
    expect((await loadConfig({ path: configPath, homeDir })).state).toEqual({
      type: "log",
      path: join(homeDir, ".local", "share", "engzero"),
    });

    await writeFile(
      configPath,
      'state:\n  type: log\n  path: "~/engzero-state"\nvaults: []\n',
      "utf8",
    );
    expect((await loadConfig({ path: configPath, homeDir })).state).toEqual({
      type: "log",
      path: join(homeDir, "engzero-state"),
    });
  });

  it("reads compaction settings for the event log, and leaves them out when unset", async () => {
    const homeDir = await createTempDir();
    const configPath = join(homeDir, "config.yaml");

    await writeFile(configPath, "state:\n  type: log\nvaults: []\n", "utf8");
    expect((await loadConfig({ path: configPath, homeDir })).state).not.toHaveProperty("compaction");

    await writeFile(
      configPath,
      [
        "state:",
        "  type: log",
        "  compaction:",
        "    auto: false",
        "    cadence_days: 3",
        "    retention_days: 14",
        "vaults: []",
        "",
      ].join("\n"),
      "utf8",
    );
    expect((await loadConfig({ path: configPath, homeDir })).state.compaction).toEqual({
      auto: false,
      cadenceDays: 3,
      retentionDays: 14,
    });
  });

  it.each([
    ["compaction: nope", "state.compaction must be an object."],
    ["compaction:\n    auto: sometimes", "state.compaction.auto must be true or false."],
    ["compaction:\n    cadence_days: 0", "state.compaction.cadence_days must be a number of days above zero."],
    ["compaction:\n    retention_days: soon", "state.compaction.retention_days must be a number of days above zero."],
  ])("rejects bad compaction settings (%s)", async (yaml, message) => {
    const homeDir = await createTempDir();
    const configPath = join(homeDir, "config.yaml");
    await writeFile(configPath, `state:\n  type: log\n  ${yaml}\nvaults: []\n`, "utf8");

    await expect(loadConfig({ path: configPath, homeDir })).rejects.toThrow(message);
  });

  it("rejects a state.json path for the event log and points at the importer", async () => {
    const homeDir = await createTempDir();
    const configPath = join(homeDir, "config.yaml");

    await writeFile(
      configPath,
      'state:\n  type: log\n  path: "~/.local/share/engzero/state.json"\nvaults: []\n',
      "utf8",
    );

    await expect(loadConfig({ path: configPath, homeDir })).rejects.toThrow(
      /must be a directory when state\.type is "log".*engzero import state-json/s,
    );
  });

  it("wraps unreadable config errors as ConfigError with cause", async () => {
    const homeDir = await createTempDir();

    const error = await loadConfig({
      path: join(homeDir, "missing.yaml"),
      homeDir,
    }).catch((error: unknown) => error);

    expect(error).toBeInstanceOf(ConfigError);
    expect(error).toMatchObject({
      code: "file-does-not-exist",
    });
    expect((error as ConfigError).cause).toBeInstanceOf(Error);
  });
});

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "engzero-config-"));
  tempDirs.push(dir);

  return dir;
}

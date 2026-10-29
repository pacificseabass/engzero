import {
  chmod,
  link,
  mkdtemp,
  readFile,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";

import { Command } from "commander";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

import { loadConfig } from "../../../src/config/loadConfig.js";

import {
  addSetupSubcommand,
  createSetupConfig,
  createTerminalPrompt,
  promptForMissingSetupOptions,
  renderSetupConfig,
  type SetupCommandDependencies,
} from "../../../src/cli/commands/setup.js";
import { ConfigError } from "../../../src/util/errors.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.map((path) => rm(path, { recursive: true, force: true })),
  );
  tempDirs.length = 0;
});

describe("renderSetupConfig", () => {
  it("renders the starter YAML config", () => {
    expect(
      renderSetupConfig({
        vaultPath: "~/vault",
        statePath: "~/.local/share/engzero/state.json",
        defaultProjectId: "agent-runtime",
        timezone: "America/Los_Angeles",
      }),
    ).toBe(
      [
        "agent:",
        '  name: "engzero"',
        '  timezone: "America/Los_Angeles"',
        "",
        "state:",
        '  type: "json"',
        '  path: "~/.local/share/engzero/state.json"',
        "",
        "vaults:",
        '  - id: "agent"',
        '    label: "engzero Agent Vault"',
        '    root_path: "~/vault"',
        "    capabilities:",
        "      - read",
        "      - write",
        "      - append",
        "",
        "projects:",
        '  default_project_id: "agent-runtime"',
        "",
      ].join("\n"),
    );
  });

  it("renders the event log as the state store when asked", () => {
    const config = renderSetupConfig({
      vaultPath: "~/vault",
      stateType: "log",
      statePath: "~/.local/share/engzero",
      defaultProjectId: "agent-runtime",
      timezone: "UTC",
    });

    expect(config).toContain(['state:', '  type: "log"', '  path: "~/.local/share/engzero"'].join("\n"));
  });
});

describe("createSetupConfig", () => {
  it("creates the default config file under the provided home directory", async () => {
    const homeDir = await createTempDir();

    const result = await createSetupConfig({
      homeDir,
      timezone: "America/Los_Angeles",
    });

    expect(result).toEqual({
      configPath: join(homeDir, ".config", "engzero", "config.yaml"),
      created: true,
    });

    await expect(readFile(result.configPath, "utf8")).resolves.toContain(
      '  timezone: "America/Los_Angeles"',
    );
  });

  it.skipIf(process.platform === "win32")("creates private config files and directories with a permissive umask", async () => {
    const homeDir = await createTempDir();
    const previousUmask = process.umask(0);
    try {
      const result = await createSetupConfig({ homeDir, timezone: "UTC" });

      expect((await stat(result.configPath)).mode & 0o777).toBe(0o600);
      expect((await stat(dirname(result.configPath))).mode & 0o777).toBe(0o700);
    } finally {
      process.umask(previousUmask);
    }
  });

  it.skipIf(process.platform === "win32")("repairs permissions when replacing an existing config", async () => {
    const homeDir = await createTempDir();
    const configPath = join(homeDir, "config.yaml");
    await writeFile(configPath, "old configuration\n");
    await chmod(configPath, 0o644);

    await createSetupConfig({ configPath, homeDir, timezone: "UTC", force: true });

    expect((await stat(configPath)).mode & 0o777).toBe(0o600);
    await expect(readFile(configPath, "utf8")).resolves.toContain('timezone: "UTC"');
  });

  it.each(["symlink", "hardlink"])("refuses to overwrite a config %s target", async (kind) => {
    const homeDir = await createTempDir();
    const target = join(homeDir, "target.txt");
    const configPath = join(homeDir, "config.yaml");
    await writeFile(target, "original\n");
    if (kind === "symlink") {
      await symlink(target, configPath, "file");
    } else {
      await link(target, configPath);
    }

    await expect(createSetupConfig({
      configPath, homeDir, timezone: "UTC", force: true,
    })).rejects.toThrow(ConfigError);

    await expect(readFile(target, "utf8")).resolves.toBe("original\n");
  });

  it("creates a config at an explicit path", async () => {
    const homeDir = await createTempDir();
    const configPath = join(homeDir, "custom", "config.yaml");

    const result = await createSetupConfig({
      configPath,
      homeDir,
      vaultPath: "~/obsidian/engzero",
      statePath: "~/state.json",
      defaultProjectId: "demo",
      timezone: "UTC",
    });

    const config = await readFile(result.configPath, "utf8");

    expect(result.configPath).toBe(configPath);
    expect(config).toContain('    root_path: "~/obsidian/engzero"');
    expect(config).toContain('  path: "~/state.json"');
    expect(config).toContain('  default_project_id: "demo"');
  });

  it("refuses to overwrite an existing config by default", async () => {
    const homeDir = await createTempDir();
    const configPath = join(homeDir, "config.yaml");

    await createSetupConfig({ configPath, homeDir, timezone: "UTC" });

    const error = await createSetupConfig({
      configPath,
      homeDir,
      timezone: "UTC",
    }).catch((error: unknown) => error);

    expect(error).toBeInstanceOf(ConfigError);
    expect(error).toMatchObject({
      code: "config-already-exists",
    });
    expect((error as ConfigError).cause).toBeInstanceOf(Error);
  });

  it("overwrites an existing config when force is enabled", async () => {
    const homeDir = await createTempDir();
    const configPath = join(homeDir, "config.yaml");

    await createSetupConfig({
      configPath,
      homeDir,
      defaultProjectId: "first",
      timezone: "UTC",
    });
    await createSetupConfig({
      configPath,
      homeDir,
      defaultProjectId: "second",
      timezone: "UTC",
      force: true,
    });

    await expect(readFile(configPath, "utf8")).resolves.toContain(
      '  default_project_id: "second"',
    );
  });
});

describe("promptForMissingSetupOptions", () => {
  it("prompts for missing values and preserves provided flags", async () => {
    const homeDir = await createTempDir();
    const questions: string[] = [];
    const answers = ["~/vault", "~/state.json", "demo", "UTC"];

    const options = await promptForMissingSetupOptions(
      {
        configPath: join(homeDir, "config.yaml"),
        homeDir,
      },
      async (question) => {
        questions.push(question);
        return answers.shift() ?? "";
      },
    );

    expect(questions.map((question) => question.split(" [")[0])).toEqual([
      "Agent vault path",
      "State path",
      "Default project id",
      "Timezone",
    ]);
    expect(options).toMatchObject({
      configPath: join(homeDir, "config.yaml"),
      vaultPath: "~/vault",
      statePath: "~/state.json",
      defaultProjectId: "demo",
      timezone: "UTC",
      homeDir,
    });
  });

  it("uses default values for blank prompt answers", async () => {
    const homeDir = await createTempDir();
    const options = await promptForMissingSetupOptions(
      {
        homeDir,
      },
      async () => "",
    );

    expect(options).toMatchObject({
      configPath: join(homeDir, ".config", "engzero", "config.yaml"),
      vaultPath: "~/Obsidian/agent-vault",
      statePath: "~/.local/share/engzero/state.json",
      defaultProjectId: "agent-runtime",
      homeDir,
    });
    expect(options.timezone).toEqual(expect.any(String));
  });

  it("offers a state directory, not a state.json, when the event log is chosen", async () => {
    const homeDir = await createTempDir();
    const options = await promptForMissingSetupOptions(
      { homeDir, stateType: "log" },
      async () => "",
    );
    const result = await createSetupConfig({ ...options, timezone: "UTC" });

    expect(options.statePath).toBe("~/.local/share/engzero");
    expect(await readFile(result.configPath, "utf8")).toContain(
      ['state:', '  type: "log"', '  path: "~/.local/share/engzero"'].join("\n"),
    );
    // What it writes loads as an event log config.
    expect((await loadConfig({ path: result.configPath, homeDir })).state).toEqual({
      type: "log",
      path: join(homeDir, ".local", "share", "engzero"),
    });
  });

  it("rejects a state type it does not know", async () => {
    const homeDir = await createTempDir();

    await expect(createSetupConfig({ homeDir, stateType: "sqlite" })).rejects.toThrow(
      'Unsupported state type "sqlite". Expected json or log.',
    );
  });

  it("does not prompt when all values are provided", async () => {
    const homeDir = await createTempDir();
    let promptCount = 0;

    const options = await promptForMissingSetupOptions(
      {
        configPath: join(homeDir, "config.yaml"),
        vaultPath: "~/vault",
        statePath: "~/state.json",
        defaultProjectId: "demo",
        timezone: "UTC",
        homeDir,
      },
      async () => {
        promptCount += 1;
        return "";
      },
    );

    expect(promptCount).toBe(0);
    expect(options.timezone).toBe("UTC");
  });
});

describe("setup command", () => {
  it("writes every flag value without prompting", async () => {
    const homeDir = await createTempDir();
    const configPath = join(homeDir, "custom", "config.yaml");
    const logs: string[] = [];

    await runSetupCommand(
      [
        "--config",
        configPath,
        "--vault-path",
        "~/vault",
        "--state-path",
        "~/state.json",
        "--default-project",
        "foo",
        "--timezone",
        "UTC",
      ],
      {
        homeDir,
        log: (message) => logs.push(message),
        prompt: async (question) => {
          throw new Error(`Unexpected prompt: ${question}`);
        },
      },
    );

    expect(logs).toEqual([`Created config: ${configPath}`]);
    expect(parseYaml(await readFile(configPath, "utf8"))).toEqual({
      agent: { name: "engzero", timezone: "UTC" },
      state: { type: "json", path: "~/state.json" },
      vaults: [
        {
          id: "agent",
          label: "engzero Agent Vault",
          root_path: "~/vault",
          capabilities: ["read", "write", "append"],
        },
      ],
      projects: { default_project_id: "foo" },
    });
  });

  it("asks every question in order when no flags are passed", async () => {
    const homeDir = await createTempDir();
    const questions: string[] = [];

    await runSetupCommand([], {
      homeDir,
      log: () => undefined,
      prompt: async (question) => {
        questions.push(question);
        return "";
      },
    });

    expect(questions.map((question) => question.split(" [")[0])).toEqual([
      "Config path",
      "Agent vault path",
      "State path",
      "Default project id",
      "Timezone",
    ]);
    const config = parseYaml(
      await readFile(join(homeDir, ".config", "engzero", "config.yaml"), "utf8"),
    ) as { projects: { default_project_id: string } };
    expect(config.projects.default_project_id).toBe("agent-runtime");
  });

  it("passes --state-type through to the prompts and the config writer", async () => {
    const homeDir = await createTempDir();
    const questions: string[] = [];

    await runSetupCommand(["--state-type", "log"], {
      homeDir,
      log: () => undefined,
      prompt: async (question) => {
        questions.push(question);
        return "";
      },
    });

    const config = parseYaml(
      await readFile(join(homeDir, ".config", "engzero", "config.yaml"), "utf8"),
    ) as { state: { type: string; path: string } };
    expect(config.state.type).toBe("log");
    expect(questions).toContain(`State path [${config.state.path}]: `);
  });

  it("passes --force through to the config writer", async () => {
    const homeDir = await createTempDir();
    const configPath = join(homeDir, "config.yaml");
    await writeFile(configPath, "old configuration\n");
    const flags = [
      "--config", configPath,
      "--vault-path", "~/vault",
      "--state-path", "~/state.json",
      "--default-project", "foo",
      "--timezone", "UTC",
    ];
    const dependencies: SetupCommandDependencies = {
      homeDir,
      log: () => undefined,
      prompt: async () => {
        throw new Error("Unexpected prompt");
      },
    };

    await expect(runSetupCommand(flags, dependencies)).rejects.toMatchObject({
      code: "config-already-exists",
    });
    await runSetupCommand([...flags, "--force"], dependencies);

    await expect(readFile(configPath, "utf8")).resolves.toContain(
      '  default_project_id: "foo"',
    );
  });
});

describe("createTerminalPrompt", () => {
  it("returns typed answers and fails clearly once input ends", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const terminal = createTerminalPrompt({ input, output });

    try {
      const first = terminal.ask("Config path [x]: ");
      // Piped input delivers several lines in one chunk; none may be lost.
      input.write("~/config.yaml\n~/vault\n");
      await expect(first).resolves.toBe("~/config.yaml");
      await expect(terminal.ask("Agent vault path [v]: ")).resolves.toBe(
        "~/vault",
      );

      const second = terminal.ask("Default project id [agent-runtime]: ");
      input.end();
      const error = await second.catch((error: unknown) => error);

      expect(error).toBeInstanceOf(ConfigError);
      expect(error).toMatchObject({ code: "setup-input-closed" });
      expect((error as ConfigError).message).toContain(
        'Input ended before "Default project id" was answered',
      );
      await expect(terminal.ask("Timezone [UTC]: ")).rejects.toMatchObject({
        code: "setup-input-closed",
      });
    } finally {
      terminal.close();
    }
  });
});

async function runSetupCommand(
  args: string[],
  dependencies: SetupCommandDependencies,
): Promise<void> {
  const program = new Command();
  program.exitOverride();
  addSetupSubcommand(program, dependencies);

  await program.parseAsync(["setup", ...args], { from: "user" });
}

async function createTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "engzero-setup-"));
  tempDirs.push(dir);

  return dir;
}

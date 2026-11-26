import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { parse } from "yaml";

import { ConfigError, formatError } from "../util/errors.js";
import type { VaultCapability, VaultConfig } from "../vaults/vaultTypes.js";
import {
  DEFAULT_CONFIG_ENV_VAR,
  getDefaultConfigPath,
  getDefaultLogStatePath,
  getDefaultStatePath,
} from "./defaultConfig.js";
import type {
  AgentRuntimeConfig,
  CompactionConfig,
  RawAgentRuntimeConfig,
} from "./configSchema.js";

export type LoadConfigOptions = {
  path?: string;
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
};

export async function loadConfig(
  options: LoadConfigOptions = {},
): Promise<AgentRuntimeConfig> {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? homedir();
  const configPath = resolvePath(
    options.path ?? env[DEFAULT_CONFIG_ENV_VAR] ?? getDefaultConfigPath(homeDir),
    homeDir,
  );

  let raw: string;

  try {
    raw = await readFile(configPath, "utf8");
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      throw new ConfigError(
        `Failed to read config at ${configPath}: ${formatError(error)}`,
        "file-does-not-exist",
        { cause: error },
      );
    }
    throw new ConfigError(
      `Failed to read config at ${configPath}: ${formatError(error)}`,
      "config-read-failed",
      { cause: error },
    );
  }

  let parsed: unknown;

  try {
    parsed = parse(raw);
  } catch (error) {
    throw new ConfigError(
      `Failed to parse config at ${configPath}: ${formatError(error)}`,
      "config-parse-failed",
      { cause: error },
    );
  }

  return normalizeConfig(parsed, {
    configPath,
    homeDir,
  });
}

export function normalizeConfig(
  value: unknown,
  context: { configPath: string; homeDir?: string },
): AgentRuntimeConfig {
  const homeDir = context.homeDir ?? homedir();

  if (!isRecord(value)) {
    throw new ConfigError(`Config at ${context.configPath} must be an object.`);
  }

  const raw = value as RawAgentRuntimeConfig;

  return {
    agent: normalizeAgent(raw),
    state: normalizeState(raw, homeDir),
    vaults: normalizeVaults(raw.vaults, homeDir),
    projects: normalizeProjects(raw),
  };
}

function normalizeAgent(raw: RawAgentRuntimeConfig): AgentRuntimeConfig["agent"] {
  return {
    name: readOptionalString(raw.agent?.name, "agent.name") ?? "engzero",
    timezone:
      readOptionalString(raw.agent?.timezone, "agent.timezone") ??
      Intl.DateTimeFormat().resolvedOptions().timeZone,
  };
}

function normalizeState(
  raw: RawAgentRuntimeConfig,
  homeDir: string,
): AgentRuntimeConfig["state"] {
  const stateType = readOptionalString(raw.state?.type, "state.type") ?? "json";
  const configuredPath = readOptionalString(raw.state?.path, "state.path");

  if (stateType === "log") {
    const path = resolvePath(configuredPath ?? getDefaultLogStatePath(homeDir), homeDir);
    if (path.endsWith(".json")) {
      throw new ConfigError(
        `state.path must be a directory when state.type is "log", but got ${path}. ` +
          "Import that file with `engzero import state-json` and point state.path at a directory.",
      );
    }

    const compaction = normalizeCompaction(raw.state?.compaction);

    return { type: "log", path, ...(compaction === undefined ? {} : { compaction }) };
  }

  if (stateType !== "json") {
    throw new ConfigError(`Unsupported state.type "${stateType}".`);
  }

  return {
    type: "json",
    path: resolvePath(configuredPath ?? getDefaultStatePath(homeDir), homeDir),
  };
}

function normalizeCompaction(value: unknown): CompactionConfig | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (!isRecord(value)) {
    throw new ConfigError("state.compaction must be an object.");
  }

  const days = (keys: string[], field: string): number | undefined => {
    const found = keys.map((key) => value[key]).find((item) => item !== undefined);
    if (found === undefined) {
      return undefined;
    }
    if (typeof found !== "number" || !Number.isFinite(found) || found <= 0) {
      throw new ConfigError(`${field} must be a number of days above zero.`);
    }

    return found;
  };
  const auto = value.auto;
  if (auto !== undefined && typeof auto !== "boolean") {
    throw new ConfigError("state.compaction.auto must be true or false.");
  }
  const cadenceDays = days(["cadence_days", "cadenceDays"], "state.compaction.cadence_days");
  const retentionDays = days(
    ["retention_days", "retentionDays"],
    "state.compaction.retention_days",
  );

  return {
    ...(auto === undefined ? {} : { auto }),
    ...(cadenceDays === undefined ? {} : { cadenceDays }),
    ...(retentionDays === undefined ? {} : { retentionDays }),
  };
}

function normalizeVaults(value: unknown, homeDir: string): VaultConfig[] {
  if (value === undefined) {
    return [];
  }

  if (!Array.isArray(value)) {
    throw new ConfigError("vaults must be an array.");
  }

  const seenIds = new Set<string>();

  return value.map((entry, index) => {
    if (!isRecord(entry)) {
      throw new ConfigError(`vaults[${index}] must be an object.`);
    }

    const id = readRequiredString(entry.id, `vaults[${index}].id`);

    if (seenIds.has(id)) {
      throw new ConfigError(`Duplicate vault id "${id}".`);
    }

    seenIds.add(id);

    return {
      id,
      label: readRequiredString(entry.label, `vaults[${index}].label`),
      rootPath: resolvePath(
        readRequiredString(entry.root_path, `vaults[${index}].root_path`),
        homeDir,
      ),
      capabilities: normalizeCapabilities(
        entry.capabilities,
        `vaults[${index}].capabilities`,
      ),
    };
  });
}

function normalizeProjects(
  raw: RawAgentRuntimeConfig,
): AgentRuntimeConfig["projects"] {
  const defaultProjectId =
    readOptionalString(
      raw.projects?.default_project_id,
      "projects.default_project_id",
    ) ??
    readOptionalString(
      raw.projects?.defaultProjectId,
      "projects.defaultProjectId",
    );

  return {
    ...(defaultProjectId ? { defaultProjectId } : {}),
  };
}

function normalizeCapabilities(
  value: unknown,
  field: string,
): VaultCapability[] {
  if (!Array.isArray(value)) {
    throw new ConfigError(`${field} must be an array.`);
  }

  const capabilities = value.map((item, index) => {
    const capability = readRequiredString(item, `${field}[${index}]`);

    if (!isVaultCapability(capability)) {
      throw new ConfigError(`Unsupported vault capability "${capability}".`);
    }

    return capability;
  });

  return Array.from(new Set(capabilities));
}

function isVaultCapability(value: string): value is VaultCapability {
  return (
    value === "read" ||
    value === "write" ||
    value === "append" ||
    value === "delete"
  );
}

function readRequiredString(value: unknown, field: string): string {
  const result = readOptionalString(value, field);

  if (result === undefined) {
    throw new ConfigError(`${field} is required.`);
  }

  return result;
}

function readOptionalString(value: unknown, field: string): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }

  if (typeof value !== "string") {
    throw new ConfigError(`${field} must be a string.`);
  }

  const trimmed = value.trim();

  return trimmed.length > 0 ? trimmed : undefined;
}

function resolvePath(path: string, homeDir: string): string {
  const expanded =
    path === "~" || path.startsWith("~/") ? join(homeDir, path.slice(2)) : path;

  return isAbsolute(expanded) ? expanded : resolve(expanded);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && "code" in error;
}

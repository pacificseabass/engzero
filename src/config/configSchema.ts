import type { VaultConfig } from "../vaults/vaultTypes.js";

/**
 * Where engzero keeps its state.
 *
 * - `log`: the event log. `path` is a directory holding `log/` (the only
 *   part meant to be synced between machines) and the local `index.sqlite`.
 * - `json`: the original single `state.json`. `path` is that file. It is
 *   frozen and is imported into the log with `engzero import state-json`.
 */
export type StateConfig = {
  type: "json" | "log";
  path: string;
};

export type AgentConfig = {
  name: string;
  timezone: string;
};

export type ProjectsConfig = {
  defaultProjectId?: string;
};

export type AgentRuntimeConfig = {
  agent: AgentConfig;
  state: StateConfig;
  vaults: VaultConfig[];
  projects: ProjectsConfig;
};

export type RawAgentRuntimeConfig = {
  agent?: {
    name?: unknown;
    timezone?: unknown;
  };
  state?: {
    type?: unknown;
    path?: unknown;
  };
  vaults?: unknown;
  projects?: {
    default_project_id?: unknown;
    defaultProjectId?: unknown;
  };
};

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
  /** Event log only. Present when the config sets any of it. */
  compaction?: CompactionConfig;
};

/**
 * How the event log compacts itself. A snapshot is taken when one is due as
 * a process exits, and raw segments it covers are deleted once they are older
 * than the retention window.
 */
export type CompactionConfig = {
  /** Set false to compact only when `engzero compact` is run. Default true. */
  auto?: boolean;
  /** Days between automatic snapshots. Default 7. */
  cadenceDays?: number;
  /** Days a covered entry's raw log line is kept. Default 30. */
  retentionDays?: number;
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
    compaction?: unknown;
  };
  vaults?: unknown;
  projects?: {
    default_project_id?: unknown;
    defaultProjectId?: unknown;
  };
};

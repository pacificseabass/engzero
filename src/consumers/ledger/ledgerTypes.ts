import type { MemoryUpdateRef } from "../../memory/memoryTypes.js";

/**
 * The lists of values the ledger knows by name. They are suggestions, not
 * gates: kinds, statuses and validation kinds are open strings, and a value
 * outside these lists is stored and flagged, never refused.
 *
 * This module is the one place the lists live. The CLI, the MCP server and
 * the rules all read them from here.
 */
export const KNOWN_EVENT_KINDS = [
  "created",
  "meta_updated",
  "note",
  "decision",
  "handoff",
  "hold",
  "release",
  "claim",
  "transfer",
  "lesson",
  "review_finding",
  "file_changed",
  "plan_updated",
  "status_changed",
  "validation_recorded",
  "failure_recorded",
  "memory_written",
  "closed",
  "revert",
] as const;

export const KNOWN_STATUSES = [
  "created",
  "planning",
  "executing",
  "validating",
  "ready_for_review",
  "deployed",
  "failed",
  "closed",
  "abandoned",
] as const;

/** No status change counts after one of these. */
export const TERMINAL_STATUSES = ["closed", "abandoned"] as const;

export const KNOWN_VALIDATION_KINDS = ["test", "build", "lint", "manual", "other"] as const;

export const KNOWN_VERDICTS = ["passed", "failed", "skipped", "unknown"] as const;

export const KNOWN_SOURCES = [
  "chat",
  "cli",
  "mcp",
  "obsidian",
  "watcher",
  "manual",
  "import",
] as const;

export const RISK_LEVELS = ["low", "medium", "high"] as const;

export type RiskLevel = (typeof RISK_LEVELS)[number];

/** Where a change set's work happens. Indexed so history reads across change sets. */
export type ChangeSetLinks = {
  branch?: string;
  pr?: string;
  ticket?: string;
  worktree?: string;
};

export type DeploymentImpact = {
  hasDeploymentImpact: boolean;
  environments?: string[];
  summary?: string;
};

export type ModelTraceSummary = {
  mode?: string;
  models?: Array<{
    provider: string;
    model: string;
    role: string;
    reasonSelected?: string;
  }>;
  summary?: string;
};

/**
 * Current state of one change set, as the ledger rules fold it. The timeline
 * and the validations are not in here: they are the entries themselves.
 */
export type ChangeSetDoc = {
  id: string;
  projectId: string;
  title: string;
  goal: string;
  source: string;
  status: string;
  riskLevel: string;
  createdAt: string;
  updatedAt: string;
  closedAt?: string;
  obsidianPath: string;
  plan: string[];
  filesChanged: string[];
  reviewSummary?: string;
  deploymentImpact?: DeploymentImpact;
  rollbackNotes?: string;
  memoryUpdates: MemoryUpdateRef[];
  modelTrace?: ModelTraceSummary;
  links: ChangeSetLinks;
};

/** One line of a change set's timeline. */
export type ChangeSetEvent = {
  id: string;
  timestamp: string;
  type: string;
  message: string;
  data?: Record<string, unknown>;
  /** Who wrote it. Absent on events read from a `state.json` change set. */
  writer?: string;
  /** Reasons the entry was flagged, if any. */
  flags?: string[];
};

export type ValidationRecord = {
  id: string;
  timestamp: string;
  kind: string;
  command?: string;
  /** What the validation concluded. Absent on the `state.json` backend. */
  verdict?: string;
  /** Same value as `verdict`, under the name `state.json` used. */
  status: string;
  /** Exit code of the runner, which is separate from the verdict. */
  runnerExit?: number | null;
  reason?: string;
  executedBy?: string;
  reportedBy?: string;
  evidenceUri?: string;
  sha?: string;
  summary: string;
  logPath?: string;
};

/**
 * Two writes to the same part of a change set, made without seeing each
 * other. Both are in the log. The one that orders later is in effect until
 * someone writes that part again.
 */
export type ChangeSetConflict = {
  /** The part written twice: `status` or `meta`. */
  part: string;
  /** The write in effect. */
  entryId: string;
  writer: string;
  value: string;
  at: string;
  /** The write it was applied over without having seen it. */
  over?: { entryId: string; writer: string; value: string };
};

/** A change set without its timeline. What `list` returns. */
export type ChangeSetSummary = Omit<ChangeSetDoc, "links"> & {
  /** Absent on the `state.json` backend. */
  links?: ChangeSetLinks;
};

/**
 * A change set as callers see it: its folded state, plus a page of its
 * timeline and its validations.
 *
 * `eventCount`, `eventsCursor` and `validationCount` are absent on the
 * `state.json` backend, which always returns everything.
 */
export type ChangeSet = ChangeSetSummary & {
  /** The most recent validations, oldest first. See `validationCount` for the total. */
  testsRun: ValidationRecord[];
  validationCount?: number;
  /** The most recent events, oldest first. See `eventCount` for the total. */
  events: ChangeSetEvent[];
  eventCount?: number;
  /** Pass to `events()` to read the page before `events`. Null at the start. */
  eventsCursor?: string | null;
  /** Unsettled conflicts. Absent when there are none. */
  conflicts?: ChangeSetConflict[];
};

export const LEDGER_PREFIX = "ledger";
export const PROJECT_PREFIX = "project";

/** The parts of a change set that have their own target. */
export type LedgerLeaf = "meta" | "status" | "events" | "validations" | "plan" | "files";

export function ledgerTarget(changeSetId: string, leaf: LedgerLeaf): string {
  return `${LEDGER_PREFIX}/${changeSetId}/${leaf}`;
}

/** Scope of every target of one change set, and the key of its document. */
export function changeSetKey(changeSetId: string): string {
  return `${LEDGER_PREFIX}/${changeSetId}`;
}

export function projectTarget(projectId: string): string {
  return `${PROJECT_PREFIX}/${projectId}`;
}

export function parseLedgerTarget(
  target: string,
): { changeSetId: string; leaf: string } | null {
  const [prefix, changeSetId, leaf, ...rest] = target.split("/");
  if (prefix !== LEDGER_PREFIX || !changeSetId || !leaf || rest.length > 0) {
    return null;
  }

  return { changeSetId, leaf };
}

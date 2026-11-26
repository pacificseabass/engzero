import type { Cause } from "../../engine/entry.js";
import type { WriteNoteResult } from "../../markdown/markdownWriter.js";
import type { InitProjectInput, ProjectManifest } from "../../projects/projectTypes.js";
import type {
  ChangeSet,
  ChangeSetEvent,
  ChangeSetLinks,
  ChangeSetSummary,
  RiskLevel,
} from "./ledgerTypes.js";

export type CreateChangeSetInput = {
  projectId: string;
  goal: string;
  title?: string;
  source: string;
  riskLevel?: RiskLevel;
  links?: ChangeSetLinks;
};

export type ChangeSetFilter = {
  projectId?: string;
  status?: string;
  branch?: string;
  pr?: string;
  ticket?: string;
};

export type ShowOptions = {
  /** How many of the most recent events to include. */
  last?: number;
  /** Include the whole timeline. */
  all?: boolean;
};

export type NewEvent = {
  type: string;
  message: string;
  data?: Record<string, unknown>;
};

export type NewValidation = {
  kind: string;
  /** What the validation concluded. `status` is accepted as the older name. */
  verdict?: string;
  status?: string;
  summary: string;
  command?: string;
  logPath?: string;
  /** Exit code of the runner, kept apart from the verdict. */
  runnerExit?: number | null;
  reason?: string;
  executedBy?: string;
  reportedBy?: string;
  evidenceUri?: string;
  sha?: string;
};

/** Options every write accepts. */
export type WriteOptions = {
  /** Same key from the same session is the same write. A retry then does nothing. */
  idemKey?: string;
  /** Merged over the automatically captured cause, for example an action time. */
  cause?: Cause;
  /** Keep the entry out of any projection that leaves the machine. */
  private?: boolean;
};

export type EventPage = {
  /** Oldest first. */
  events: ChangeSetEvent[];
  /** Pass back to read the page before this one. Null at the start of the timeline. */
  cursor: string | null;
  total: number;
};

/**
 * What the CLI, the MCP server and the SDK do with change sets. Implemented
 * over the event log, and over `state.json` until that store is retired.
 */
export interface ChangeSetOperations {
  create(input: CreateChangeSetInput, options?: WriteOptions): Promise<ChangeSet>;
  get(id: string, options?: ShowOptions): Promise<ChangeSet | null>;
  list(filter?: ChangeSetFilter): Promise<ChangeSetSummary[]>;
  /** Page backwards through a change set's timeline. */
  events(id: string, options?: { limit?: number; cursor?: string }): Promise<EventPage>;
  appendEvent(id: string, event: NewEvent, options?: WriteOptions): Promise<ChangeSet>;
  setStatus(id: string, status: string, options?: WriteOptions): Promise<ChangeSet>;
  addPlanItem(id: string, item: string, options?: WriteOptions): Promise<ChangeSet>;
  addFileChanged(id: string, path: string, options?: WriteOptions): Promise<ChangeSet>;
  addValidation(
    id: string,
    validation: NewValidation,
    options?: WriteOptions,
  ): Promise<ChangeSet>;
  close(id: string, summary: string, options?: WriteOptions): Promise<ChangeSet>;
}

export type InitProjectResult = {
  project: ProjectManifest;
  note: WriteNoteResult;
};

export interface ProjectOperationsApi {
  init(input: InitProjectInput): Promise<InitProjectResult>;
  get(projectId: string): Promise<ProjectManifest | null>;
  list(): Promise<ProjectManifest[]>;
}

/** How many events a change set carries when the caller does not say. */
export const DEFAULT_EVENT_LIMIT = 20;

import type {
  ChangeSet,
  ChangeSetSummary,
} from "../consumers/ledger/ledgerTypes.js";
import type {
  ChangeSetFilter,
  ChangeSetOperations,
  CreateChangeSetInput,
  EventPage,
  NewEvent,
  NewValidation,
} from "../consumers/ledger/operations.js";
import { DEFAULT_EVENT_LIMIT } from "../consumers/ledger/operations.js";
import { ChangeSetNotFoundError } from "../util/errors.js";
import type { ChangeSetService } from "./changeSetService.js";
import type {
  ChangeSet as LegacyChangeSet,
  ChangeSetEvent as LegacyEvent,
  ChangeSetStatus,
  ValidationRecord as LegacyValidation,
} from "./changeSetTypes.js";

/**
 * The `state.json` change-set service behind the interface the CLI uses.
 *
 * This backend is frozen. It keeps its behaviour exactly: whole change sets
 * are returned with their full timeline, and a transition outside the
 * lifecycle is refused. New capability goes to the event log.
 */
export class LegacyChangeSetOperations implements ChangeSetOperations {
  constructor(private readonly service: ChangeSetService) {}

  create(input: CreateChangeSetInput): Promise<ChangeSet> {
    return this.service.create({
      projectId: input.projectId,
      goal: input.goal,
      title: input.title,
      source: input.source as LegacyChangeSet["source"],
      riskLevel: input.riskLevel,
    });
  }

  get(id: string): Promise<ChangeSet | null> {
    return this.service.get(id);
  }

  list(filter: ChangeSetFilter = {}): Promise<ChangeSetSummary[]> {
    return this.service.list({
      projectId: filter.projectId,
      status: filter.status as ChangeSetStatus | undefined,
    });
  }

  async events(id: string, options: { limit?: number; cursor?: string } = {}): Promise<EventPage> {
    const changeSet = await this.service.get(id);
    if (changeSet === null) {
      throw new ChangeSetNotFoundError(`Unable to find change set for id ${id}`);
    }
    const end = options.cursor === undefined ? changeSet.events.length : Number(options.cursor);
    const start = Math.max(0, end - (options.limit ?? DEFAULT_EVENT_LIMIT));

    return {
      events: changeSet.events.slice(start, end),
      cursor: start > 0 ? String(start) : null,
      total: changeSet.events.length,
    };
  }

  appendEvent(id: string, event: NewEvent): Promise<ChangeSet> {
    return this.service.appendEvent(id, {
      type: event.type as LegacyEvent["type"],
      message: event.message,
      ...(event.data === undefined ? {} : { data: event.data }),
    });
  }

  setStatus(id: string, status: string): Promise<ChangeSet> {
    return this.service.setStatus(id, status as ChangeSetStatus);
  }

  addPlanItem(id: string, item: string): Promise<ChangeSet> {
    return this.service.addPlanItem(id, item);
  }

  addFileChanged(id: string, path: string): Promise<ChangeSet> {
    return this.service.addFileChanged(id, path);
  }

  addValidation(id: string, validation: NewValidation): Promise<ChangeSet> {
    return this.service.addValidation(id, {
      kind: validation.kind as LegacyValidation["kind"],
      status: (validation.verdict ?? validation.status ?? "unknown") as LegacyValidation["status"],
      summary: validation.summary,
      command: validation.command,
      ...(validation.logPath === undefined ? {} : { logPath: validation.logPath }),
    });
  }

  close(id: string, summary: string): Promise<ChangeSet> {
    return this.service.close(id, summary);
  }
}

import { getChangeSetNotePath } from "../../changeSets/changeSetRenderer.js";
import { classifyRisk } from "../../changeSets/riskClassifier.js";
import type { EmitInput, Engine } from "../../engine/engine.js";
import type { ProjectManifest } from "../../projects/projectTypes.js";
import { ChangeSetNotFoundError, ProjectNotFoundError, RuntimeError } from "../../util/errors.js";
import { createChangeSetId } from "../../util/ids.js";
import { loadChangeSet, loadEvents } from "./changeSetView.js";
import {
  type ChangeSet,
  type ChangeSetDoc,
  type ChangeSetSummary,
  type LedgerLeaf,
  changeSetKey,
  ledgerTarget,
  parseLedgerTarget,
  projectTarget,
} from "./ledgerTypes.js";
import type {
  ChangeSetFilter,
  ChangeSetOperations,
  CreateChangeSetInput,
  EventPage,
  NewEvent,
  NewValidation,
  ShowOptions,
  WriteOptions,
} from "./operations.js";

type ChangeSetRow = { id: string };

/**
 * Change sets over the event log. Every mutation is one entry; reads come
 * from the projection. Nothing here decides whether a write is allowed: the
 * rules record what they think of it as flags on the entry.
 */
export class ChangeSetService implements ChangeSetOperations {
  constructor(
    private readonly engine: Engine,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async create(input: CreateChangeSetInput, options: WriteOptions = {}): Promise<ChangeSet> {
    const project = await this.engine.doc<ProjectManifest>(projectTarget(input.projectId));
    if (project === undefined) {
      throw new ProjectNotFoundError(`Unable to find project for id ${input.projectId}`);
    }

    const now = this.now();
    const id = createChangeSetId(now);
    const title = input.title ?? input.goal;

    const { entry } = await this.engine.emit({
      target: ledgerTarget(id, "meta"),
      kind: "created",
      body: {
        text: `Change set created: ${input.goal}`,
        projectId: input.projectId,
        title,
        goal: input.goal,
        source: input.source,
        riskLevel: input.riskLevel ?? classifyRisk(input.goal),
        // The change set's creation time is the time of this entry.
        obsidianPath: getChangeSetNotePath({ id, title, createdAt: now.toISOString() }),
        ...(input.links === undefined ? {} : { links: input.links }),
      },
      ...writeOptions(options),
    });

    const created = parseLedgerTarget(entry.target);
    if (entry.kind !== "created" || created?.leaf !== "meta") {
      throw new RuntimeError("Idempotency key already used for another operation.", "idem-key-in-use");
    }
    return this.require(created.changeSetId);
  }

  get(id: string, options: ShowOptions = {}): Promise<ChangeSet | null> {
    return loadChangeSet(this.engine, id, options);
  }

  async list(filter: ChangeSetFilter = {}): Promise<ChangeSetSummary[]> {
    const where: string[] = [];
    const params: string[] = [];
    const columns: Array<[column: string, value: string | undefined]> = [
      ["project_id", filter.projectId],
      ["status", filter.status],
      ["branch", filter.branch],
      ["pr", filter.pr],
      ["ticket", filter.ticket],
    ];
    for (const [column, value] of columns) {
      if (value !== undefined) {
        where.push(`${column} = ?`);
        params.push(value);
      }
    }

    const rows = await this.engine.select<ChangeSetRow>(
      "SELECT id FROM changesets" +
        (where.length > 0 ? ` WHERE ${where.join(" AND ")}` : "") +
        " ORDER BY created_at, id",
      ...params,
    );
    const summaries: ChangeSetSummary[] = [];
    for (const row of rows) {
      const doc = await this.engine.doc<ChangeSetDoc>(changeSetKey(row.id));
      if (doc !== undefined) {
        summaries.push(doc);
      }
    }

    return summaries;
  }

  async events(id: string, options: { limit?: number; cursor?: string } = {}): Promise<EventPage> {
    await this.assertExists(id);

    return loadEvents(this.engine, id, options);
  }

  appendEvent(id: string, event: NewEvent, options?: WriteOptions): Promise<ChangeSet> {
    return this.write(id, "events", options, {
      kind: event.type,
      body: {
        text: event.message,
        ...(event.data === undefined ? {} : { data: event.data }),
      },
    });
  }

  setStatus(id: string, status: string, options?: WriteOptions): Promise<ChangeSet> {
    return this.write(id, "status", options, {
      kind: "status_changed",
      body: { text: `Status changed to ${status}`, status, data: { status } },
    });
  }

  addPlanItem(id: string, item: string, options?: WriteOptions): Promise<ChangeSet> {
    return this.write(id, "plan", options, {
      kind: "plan_updated",
      body: { text: `Plan item added: ${item}`, item },
    });
  }

  addFileChanged(id: string, path: string, options?: WriteOptions): Promise<ChangeSet> {
    return this.write(id, "files", options, {
      kind: "file_changed",
      body: { text: `File changed: ${path}`, path },
    });
  }

  addValidation(
    id: string,
    validation: NewValidation,
    options?: WriteOptions,
  ): Promise<ChangeSet> {
    const { status, verdict: given, ...rest } = validation;
    const verdict = given ?? status ?? "unknown";

    return this.write(id, "validations", options, {
      kind: "validation_recorded",
      body: {
        text: `Validation ${verdict}: ${validation.summary}`,
        ...withoutUndefined(rest),
        verdict,
      },
    });
  }

  close(id: string, summary: string, options?: WriteOptions): Promise<ChangeSet> {
    return this.write(id, "status", options, {
      kind: "closed",
      body: { text: summary, status: "closed", reviewSummary: summary },
    });
  }

  private async write(
    id: string,
    leaf: LedgerLeaf,
    options: WriteOptions | undefined,
    entry: Pick<EmitInput, "kind" | "body">,
  ): Promise<ChangeSet> {
    await this.assertExists(id);
    await this.engine.emit({
      target: ledgerTarget(id, leaf),
      ...entry,
      ...writeOptions(options),
    });

    return this.require(id);
  }

  /**
   * An unknown id is still an error. The log never rejects an entry, but a
   * mistyped id is a loud failure for the caller, not something to record.
   */
  private async assertExists(id: string): Promise<void> {
    if ((await this.engine.doc(changeSetKey(id))) === undefined) {
      throw new ChangeSetNotFoundError(`Unable to find change set for id ${id}`);
    }
  }

  private async require(id: string): Promise<ChangeSet> {
    const changeSet = await loadChangeSet(this.engine, id);
    if (changeSet === null) {
      throw new ChangeSetNotFoundError(`Unable to find change set for id ${id}`);
    }

    return changeSet;
  }
}

function writeOptions(options: WriteOptions = {}): Pick<EmitInput, "idemKey" | "cause" | "private"> {
  return withoutUndefined({
    idemKey: options.idemKey,
    cause: options.cause,
    private: options.private,
  });
}

function withoutUndefined<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(
    Object.entries(value).filter(([, field]) => field !== undefined),
  ) as T;
}

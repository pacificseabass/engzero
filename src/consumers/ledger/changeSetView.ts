import type { Engine } from "../../engine/engine.js";
import type { ProjectedEntry } from "../../engine/projection/queries.js";
import { entryTime } from "./ledgerRules.js";
import {
  type ChangeSet,
  type ChangeSetDoc,
  type ChangeSetEvent,
  type ValidationRecord,
  changeSetKey,
  ledgerTarget,
} from "./ledgerTypes.js";
import { DEFAULT_EVENT_LIMIT, type EventPage, type ShowOptions } from "./operations.js";

const PAGE_SIZE = 500;

/**
 * A timeline line from an entry. Every entry under a change set is an event:
 * notes and decisions, and also status changes, plan items, files and
 * validations, each of which is one entry on its own target.
 */
export function toEvent(item: ProjectedEntry): ChangeSetEvent {
  const { entry } = item;
  const body = entry.body;
  const event: ChangeSetEvent = {
    // An imported event keeps the id it had in `state.json`.
    id: typeof body.eventId === "string" ? body.eventId : entry.id,
    timestamp: entryTime(entry),
    type: entry.kind,
    message: typeof body.text === "string" ? body.text : "",
    writer: entry.writer,
  };
  if (isRecord(body.data)) {
    event.data = body.data;
  }
  if (item.flags.length > 0) {
    event.flags = item.flags;
  }

  return event;
}

export function toValidation(item: ProjectedEntry): ValidationRecord {
  const { entry } = item;
  const body = entry.body;
  const text = (field: string): string | undefined => {
    const value = body[field];

    return typeof value === "string" ? value : undefined;
  };
  const verdict = text("verdict") ?? "unknown";
  const record: ValidationRecord = {
    id: text("validationId") ?? entry.id,
    timestamp: entryTime(entry),
    kind: text("kind") ?? "other",
    verdict,
    status: verdict,
    summary: text("summary") ?? "",
  };
  for (const field of [
    "command",
    "logPath",
    "reason",
    "executedBy",
    "reportedBy",
    "evidenceUri",
    "sha",
  ] as const) {
    const value = text(field);
    if (value !== undefined) {
      record[field] = value;
    }
  }
  if (typeof body.runnerExit === "number" || body.runnerExit === null) {
    record.runnerExit = body.runnerExit;
  }

  return record;
}

/** One page of a change set's timeline, newest page first, each page oldest first. */
export async function loadEvents(
  engine: Engine,
  changeSetId: string,
  options: { limit?: number; cursor?: string } = {},
): Promise<EventPage> {
  const scope = changeSetKey(changeSetId);
  const page = await engine.query({
    scope,
    order: "desc",
    limit: options.limit ?? DEFAULT_EVENT_LIMIT,
    cursor: options.cursor,
  });

  return {
    events: page.entries.reverse().map(toEvent),
    cursor: page.cursor,
    total: await engine.count({ scope }),
  };
}

async function loadAllEvents(engine: Engine, changeSetId: string): Promise<ChangeSetEvent[]> {
  const events: ChangeSetEvent[] = [];
  let cursor: string | undefined;
  do {
    const page = await engine.query({
      scope: changeSetKey(changeSetId),
      order: "asc",
      limit: PAGE_SIZE,
      cursor,
    });
    events.push(...page.entries.map(toEvent));
    cursor = page.cursor ?? undefined;
  } while (cursor !== undefined);

  return events;
}

/** Validations of a change set, oldest first: all of them, or only the most recent. */
async function loadValidations(
  engine: Engine,
  changeSetId: string,
  last?: number,
): Promise<ValidationRecord[]> {
  const target = ledgerTarget(changeSetId, "validations");
  if (last !== undefined) {
    const page = await engine.query({ target, order: "desc", limit: last });

    return page.entries.reverse().map(toValidation);
  }

  const records: ValidationRecord[] = [];
  let cursor: string | undefined;
  do {
    const page = await engine.query({ target, order: "asc", limit: PAGE_SIZE, cursor });
    records.push(...page.entries.map(toValidation));
    cursor = page.cursor ?? undefined;
  } while (cursor !== undefined);

  return records;
}

/**
 * Assemble a change set from its folded document and a page of its entries.
 * Returns null when nothing has been written under that id.
 */
export async function loadChangeSet(
  engine: Engine,
  changeSetId: string,
  options: ShowOptions = {},
): Promise<ChangeSet | null> {
  const doc = await engine.doc<ChangeSetDoc>(changeSetKey(changeSetId));
  if (doc === undefined) {
    return null;
  }

  const validationCount = await engine.count({
    target: ledgerTarget(changeSetId, "validations"),
  });
  if (options.all === true) {
    const events = await loadAllEvents(engine, changeSetId);

    return {
      ...doc,
      testsRun: await loadValidations(engine, changeSetId),
      validationCount,
      events,
      eventCount: events.length,
      eventsCursor: null,
    };
  }

  // Both lists are capped, so the size of what is returned does not grow
  // with the change set's history.
  const last = options.last ?? DEFAULT_EVENT_LIMIT;
  const page = await loadEvents(engine, changeSetId, { limit: last });

  return {
    ...doc,
    testsRun: await loadValidations(engine, changeSetId, last),
    validationCount,
    events: page.events,
    eventCount: page.total,
    eventsCursor: page.cursor,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

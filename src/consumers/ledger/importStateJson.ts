import type {
  ChangeSet as LegacyChangeSet,
  ChangeSetEvent as LegacyEvent,
  ValidationRecord as LegacyValidation,
} from "../../changeSets/changeSetTypes.js";
import { canonicalJson, sha256Hex } from "../../engine/canonical.js";
import type { EmitInput, Engine } from "../../engine/engine.js";
import type { EntryBody } from "../../engine/entry.js";
import type { ProjectManifest } from "../../projects/projectTypes.js";
import type { AgentRuntimeState } from "../../state/stateTypes.js";
import { slugify } from "../../util/ids.js";
import {
  type ChangeSetDoc,
  type LedgerLeaf,
  changeSetKey,
  ledgerTarget,
  projectTarget,
} from "./ledgerTypes.js";

/** Target of the record an import leaves behind for `doctor`. */
export const IMPORT_TARGET = "sys/import";
export const IMPORT_KIND = "import";
export const IMPORT_CLIENT = "import";
export const IMPORT_SESSION = "state-json";

const PLAN_PREFIX = "Plan item added: ";
const FILE_PREFIX = "File changed: ";
const LESSON_PATTERN = /^(\S+-lesson\/v1)\s*([\s\S]*)$/;

export type ImportCounts = {
  projects: number;
  changeSets: number;
  events: number;
  validations: number;
};

export type ImportReport = {
  /** What the source file holds. */
  source: ImportCounts;
  /** Entries written by this run. Zero everywhere when the file was already imported. */
  written: {
    entries: number;
    lessons: number;
    /** Entries added because state could not be derived from the events alone. */
    reconciled: number;
  };
  /** Projects left alone because the log already had them. */
  projectsSkipped: string[];
  /** Change sets flagged for review because another machine's import did not have them. */
  orphanRoots: string[];
  /** Change sets whose folded state differs from the source after import. */
  mismatches: Array<{ changeSetId: string; fields: string[] }>;
  changeSetIds: string[];
};

/** The body of the record an import writes, so a later run can be checked. */
export type ImportRecord = {
  host: string;
  sourcePath: string;
  sourceDigest: string;
  counts: ImportCounts;
};

type Emitted = {
  id: string;
  /** False when the entry was already in the log from an earlier run. */
  written: boolean;
};

type Emit = (input: EmitInput) => Promise<Emitted>;

type Mapped = {
  leaf: LedgerLeaf;
  kind: string;
  body: EntryBody;
  /** The validation a `validation_recorded` event was paired with. */
  validationId?: string;
};

/**
 * Replay a `state.json` into the log. Meant to run once per machine, and safe
 * to run again: every entry's idempotency key comes from the ids in the file,
 * so a second run writes nothing.
 *
 * `engine` must write as the import writer for the machine the file came
 * from. Original timestamps are kept as each entry's action time.
 *
 * Each old event becomes one entry on the target that carries its meaning: a
 * status change on `status`, a plan item on `plan`, and so on. Whatever the
 * events do not account for (state edited by hand, validations with no event)
 * is added afterwards, so the folded change set matches the file.
 */
export async function importStateJson(
  engine: Engine,
  state: AgentRuntimeState,
  options: { sourcePath: string; sourceText: string; host: string },
): Promise<ImportReport> {
  const changeSets = Object.values(state.changeSets).sort((a, b) =>
    a.createdAt.localeCompare(b.createdAt),
  );
  const report: ImportReport = {
    source: {
      projects: Object.keys(state.projects).length,
      changeSets: changeSets.length,
      events: changeSets.reduce((total, changeSet) => total + changeSet.events.length, 0),
      validations: changeSets.reduce((total, changeSet) => total + changeSet.testsRun.length, 0),
    },
    written: { entries: 0, lessons: 0, reconciled: 0 },
    projectsSkipped: [],
    orphanRoots: [],
    mismatches: [],
    changeSetIds: changeSets.map((changeSet) => changeSet.id),
  };

  // A completed import may have been published by another machine. Only
  // trust its completion record once that writer's prefix has arrived.
  const sourceDigest = sha256Hex(options.sourceText);
  const completed = await engine.select(
    "SELECT 1 FROM entries e WHERE e.target = ? AND e.kind = ? AND e.client = ? " +
      "AND e.idem_key = ? AND e.seq = (SELECT COUNT(*) FROM entries p " +
      "WHERE p.writer = e.writer AND p.seq <= e.seq) LIMIT 1",
    IMPORT_TARGET, IMPORT_KIND, IMPORT_CLIENT, `import:${sourceDigest}`,
  );
  if (completed.length > 0) {
    report.mismatches = (await verifyStateJson(engine, state)).mismatches;
    return report;
  }

  const emit: Emit = async (input) => {
    const result = await engine.emit(input);
    if (!result.duplicate) {
      report.written.entries += 1;
    }

    return { id: result.entry.id, written: !result.duplicate };
  };

  // Another machine's import having run first is what makes a change set that
  // only this machine has worth a second look.
  const otherImports = await engine.select<{ n: number }>(
    "SELECT COUNT(*) AS n FROM writers WHERE client = ? AND host <> ?",
    IMPORT_CLIENT,
    options.host,
  );
  const mergingWithAnotherMachine = (otherImports[0]?.n ?? 0) > 0;

  for (const project of Object.values(state.projects)) {
    await importProject(engine, emit, project, report);
  }
  for (const changeSet of changeSets) {
    await importChangeSet(engine, emit, changeSet, mergingWithAnotherMachine, report);
  }
  for (const ref of Object.values(state.memoryUpdates)) {
    await emit({
      target: `memory/${slugify(ref.id)}`,
      kind: "memory_ref",
      idemKey: `memory:${ref.id}`,
      body: { text: ref.summary, ref },
    });
  }

  const record: ImportRecord = {
    host: options.host,
    sourcePath: options.sourcePath,
    sourceDigest,
    counts: report.source,
  };
  await emit({
    target: IMPORT_TARGET,
    kind: IMPORT_KIND,
    idemKey: `import:${record.sourceDigest}`,
    body: { text: `Imported ${options.sourcePath}`, ...record },
  });

  return report;
}

async function importProject(
  engine: Engine,
  emit: Emit,
  project: ProjectManifest,
  report: ImportReport,
): Promise<void> {
  const target = projectTarget(project.projectId);
  const existing = await engine.head(target);
  if (existing !== undefined) {
    const mine = await engine.entry(existing.entryId);
    if (mine?.entry.writer !== engine.writer) {
      // Registered natively or by another machine's import. Leave it be.
      report.projectsSkipped.push(project.projectId);
    }

    return;
  }
  await emit({
    target,
    kind: "project_registered",
    idemKey: `project:${project.projectId}`,
    body: { text: `Project registered: ${project.projectId}`, manifest: project },
  });
}

async function importChangeSet(
  engine: Engine,
  emit: Emit,
  changeSet: LegacyChangeSet,
  mergingWithAnotherMachine: boolean,
  report: ImportReport,
): Promise<void> {
  const id = changeSet.id;
  const existingDoc = await engine.doc<ChangeSetDoc>(changeSetKey(id));
  const prior = await engine.select<{
    id: string; kind: string; ts: string; message: string; data: string | null;
  }>(
    "SELECT json_extract(body, '$.eventId') AS id, kind, action_ts AS ts, " +
      "json_extract(body, '$.text') AS message, body -> '$.data' AS data " +
      "FROM entries WHERE scope = ? AND client = ? AND writer <> ? " +
      "AND json_type(body, '$.eventId') = 'text'",
    changeSetKey(id), IMPORT_CLIENT, engine.writer,
  );
  const shared = new Map<string, number>();
  for (const row of prior) {
    const key = canonicalJson([row.id, row.kind, row.ts, row.message, JSON.parse(row.data ?? "null")]);
    shared.set(key, (shared.get(key) ?? 0) + 1);
  }
  const importedElsewhere = (event: LegacyEvent): boolean => {
    const key = canonicalJson([event.id, event.type, event.timestamp, event.message, event.data ?? null]);
    const count = shared.get(key) ?? 0;
    if (count === 0) {
      return false;
    }
    shared.set(key, count - 1);
    return true;
  };
  const orphanRoot = mergingWithAnotherMachine && existingDoc === undefined;
  if (orphanRoot) {
    report.orphanRoots.push(id);
  }

  const created = changeSet.events.find((event) => event.type === "created");
  if (created === undefined || !importedElsewhere(created)) {
    await emit({
      target: ledgerTarget(id, "meta"),
      kind: "created",
      idemKey: `${id}:meta`,
      cause: { actionTs: created?.timestamp ?? changeSet.createdAt },
      body: withoutUndefined({
        text: created?.message ?? `Change set created: ${changeSet.goal}`,
        eventId: created?.id,
        data: created?.data,
        synthetic: created === undefined ? true : undefined,
        projectId: changeSet.projectId,
        title: changeSet.title,
        goal: changeSet.goal,
        source: changeSet.source,
        riskLevel: changeSet.riskLevel,
        obsidianPath: changeSet.obsidianPath,
        createdAt: changeSet.createdAt,
        reviewSummary: changeSet.reviewSummary,
        rollbackNotes: changeSet.rollbackNotes,
        deploymentImpact: changeSet.deploymentImpact,
        modelTrace: changeSet.modelTrace,
        memoryUpdates: changeSet.memoryUpdates,
        orphanRoot: orphanRoot ? true : undefined,
      }),
    });
  }

  const unpaired = new Set(changeSet.testsRun);
  const seenKeys = new Set<string>();
  for (const event of changeSet.events) {
    if (event === created) {
      continue;
    }
    let idemKey = `${id}:${event.id}`;
    // Event ids are short and random. A repeat within one change set must
    // not be mistaken for a retry.
    for (let n = 2; seenKeys.has(idemKey); n += 1) {
      idemKey = `${id}:${event.id}#${n}`;
    }
    seenKeys.add(idemKey);
    const mapped = mapEvent(event, unpaired);
    if (importedElsewhere(event)) {
      continue;
    }

    const entry = await emit({
      target: ledgerTarget(id, mapped.leaf),
      kind: mapped.kind,
      idemKey,
      cause: { actionTs: event.timestamp },
      body: mapped.body,
    });
    if (await importLesson(emit, id, event, entry.id)) {
      report.written.lessons += 1;
    }
  }

  const validationsElsewhere = await importedValidations(engine, id);
  for (const validation of unpaired) {
    const writer = validationsElsewhere.get(validation.id);
    if (writer !== undefined && writer !== engine.writer) {
      continue;
    }
    report.written.reconciled += await emitNew(emit, {
      target: ledgerTarget(id, "validations"),
      kind: "validation_recorded",
      idemKey: `${id}:${validation.id}`,
      cause: { actionTs: validation.timestamp },
      body: {
        text: `Validation ${validation.status}: ${validation.summary}`,
        synthetic: true,
        ...validationBody(validation),
      },
    });
  }

  report.written.reconciled += await reconcile(engine, emit, changeSet);

  const fields = differingFields(changeSet, await engine.doc<ChangeSetDoc>(changeSetKey(id)));
  if (fields.length > 0) {
    report.mismatches.push({ changeSetId: id, fields });
  }
}

/** Decide which target an old event belongs on. */
function mapEvent(event: LegacyEvent, unpaired: Set<LegacyValidation>): Mapped {
  const base: EntryBody = withoutUndefined({
    text: event.message,
    eventId: event.id,
    data: event.data,
  });
  const status = event.data?.status;

  if (event.type === "status_changed" && typeof status === "string") {
    return { leaf: "status", kind: event.type, body: { ...base, status } };
  }
  if (event.type === "closed") {
    return {
      leaf: "status",
      kind: event.type,
      body: { ...base, status: "closed", reviewSummary: event.message },
    };
  }
  if (event.type === "plan_updated" && event.message.startsWith(PLAN_PREFIX)) {
    return {
      leaf: "plan",
      kind: event.type,
      body: { ...base, item: event.message.slice(PLAN_PREFIX.length) },
    };
  }
  if (event.type === "file_changed" && event.message.startsWith(FILE_PREFIX)) {
    return {
      leaf: "files",
      kind: event.type,
      body: { ...base, path: event.message.slice(FILE_PREFIX.length) },
    };
  }
  if (event.type === "validation_recorded") {
    const validation = pairValidation(event, unpaired);
    if (validation !== undefined) {
      unpaired.delete(validation);

      return {
        leaf: "validations",
        kind: event.type,
        body: { ...base, ...validationBody(validation) },
        validationId: validation.id,
      };
    }
  }

  return { leaf: "events", kind: event.type, body: base };
}

/**
 * The validation an event recorded. The old service wrote both with the same
 * timestamp, and the event message repeats the status and summary.
 */
function pairValidation(
  event: LegacyEvent,
  unpaired: Set<LegacyValidation>,
): LegacyValidation | undefined {
  if (event.type !== "validation_recorded") {
    return undefined;
  }
  const candidates = [...unpaired].filter(
    (validation) => validation.timestamp === event.timestamp,
  );

  return (
    candidates.find(
      (validation) =>
        event.message === `Validation ${validation.status}: ${validation.summary}`,
    ) ?? candidates[0]
  );
}

function validationBody(validation: LegacyValidation): EntryBody {
  return withoutUndefined({
    validationId: validation.id,
    kind: validation.kind,
    verdict: validation.status,
    // The old record did not keep the runner's exit code.
    runnerExit: null,
    summary: validation.summary,
    command: validation.command,
    logPath: validation.logPath,
  });
}

/**
 * Lessons were written into note text as `<name>-lesson/v1 {...}`. Each is
 * also emitted as a proposed memory entry that points back at its event, so
 * they can be listed and reviewed.
 */
async function importLesson(
  emit: Emit,
  changeSetId: string,
  event: LegacyEvent,
  eventEntryId: string,
): Promise<boolean> {
  const match = LESSON_PATTERN.exec(event.message);
  if (match === null) {
    return false;
  }
  const [, schema, rest] = match as unknown as [string, string, string];
  const lesson = parseJson(rest.trim());
  const name =
    lesson !== undefined && typeof lesson === "object" && lesson !== null
      ? ((lesson as Record<string, unknown>).key ??
        (lesson as Record<string, unknown>).title ??
        (lesson as Record<string, unknown>).id)
      : undefined;
  const slug = slugify(`${schema} ${typeof name === "string" ? name : event.id}`);

  const { written } = await emit({
    target: `memory/${slug}`,
    kind: "promote",
    idemKey: `${changeSetId}:${event.id}:lesson`,
    parents: [eventEntryId],
    cause: { actionTs: event.timestamp },
    body: withoutUndefined({
      text: event.message,
      disposition: "proposed",
      schema,
      lesson,
      source: { changeSetId, eventId: event.id },
    }),
  });

  return written;
}

/**
 * Add what the events did not account for, so the folded change set matches
 * the file: plan items and files with no event, a status nobody recorded, and
 * meta that was edited afterwards.
 */
async function reconcile(
  engine: Engine,
  emit: Emit,
  changeSet: LegacyChangeSet,
): Promise<number> {
  const id = changeSet.id;
  const at = { actionTs: changeSet.updatedAt };
  let added = 0;
  const current = async () => (await engine.doc<ChangeSetDoc>(changeSetKey(id))) as ChangeSetDoc;

  const missingPlan = missingItems(changeSet.plan, (await current()).plan);
  for (const [index, item] of missingPlan.entries()) {
    added += await emitNew(emit, {
      target: ledgerTarget(id, "plan"),
      kind: "plan_updated",
      idemKey: `${id}:plan:${index}:${sha256Hex(item).slice(0, 12)}`,
      cause: at,
      body: { text: `${PLAN_PREFIX}${item}`, item, synthetic: true },
    });
  }

  for (const path of changeSet.filesChanged) {
    if (!(await current()).filesChanged.includes(path)) {
      added += await emitNew(emit, {
        target: ledgerTarget(id, "files"),
        kind: "file_changed",
        idemKey: `${id}:file:${sha256Hex(path).slice(0, 12)}`,
        cause: at,
        body: { text: `${FILE_PREFIX}${path}`, path, synthetic: true },
      });
    }
  }

  if ((await current()).status !== changeSet.status) {
    added += await emitNew(emit, {
      target: ledgerTarget(id, "status"),
      kind: changeSet.status === "closed" ? "closed" : "status_changed",
      idemKey: `${id}:status:${changeSet.status}`,
      cause: { actionTs: changeSet.closedAt ?? changeSet.updatedAt },
      body: withoutUndefined({
        text: `Status imported as ${changeSet.status}`,
        status: changeSet.status,
        reviewSummary: changeSet.reviewSummary,
        synthetic: true,
      }),
    });
  }

  const doc = await current();
  const drift =
    doc.reviewSummary !== changeSet.reviewSummary || doc.updatedAt !== changeSet.updatedAt;
  if (drift && changeSet.updatedAt >= doc.updatedAt) {
    added += await emitNew(emit, {
      target: ledgerTarget(id, "meta"),
      kind: "meta_updated",
      idemKey: `${id}:meta:reconcile`,
      cause: at,
      body: withoutUndefined({
        text: "Change set meta imported",
        reviewSummary: changeSet.reviewSummary,
        synthetic: true,
      }),
    });
  }

  return added;
}

/** Emit, and report 1 when the entry was new. */
async function emitNew(emit: Emit, input: EmitInput): Promise<number> {
  return (await emit(input)).written ? 1 : 0;
}

/** Items of `wanted` not matched one-for-one by `have`, in order. */
function missingItems(wanted: readonly string[], have: readonly string[]): string[] {
  const remaining = [...have];
  const missing: string[] = [];
  for (const item of wanted) {
    const index = remaining.indexOf(item);
    if (index === -1) {
      missing.push(item);
    } else {
      remaining.splice(index, 1);
    }
  }

  return missing;
}

async function importedValidations(engine: Engine, changeSetId: string): Promise<Map<string, string>> {
  const rows = await engine.select<{ original: string | null; writer: string }>(
    "SELECT json_extract(body, '$.validationId') AS original, writer FROM entries WHERE scope = ?",
    changeSetKey(changeSetId),
  );
  const writers = new Map<string, string>();
  for (const row of rows) {
    if (row.original !== null) {
      writers.set(row.original, row.writer);
    }
  }

  return writers;
}

const COMPARED_FIELDS = [
  "projectId",
  "title",
  "goal",
  "source",
  "status",
  "riskLevel",
  "createdAt",
  "updatedAt",
  "closedAt",
  "obsidianPath",
  "plan",
  "filesChanged",
  "reviewSummary",
  "deploymentImpact",
  "rollbackNotes",
  "memoryUpdates",
  "modelTrace",
] as const;

/** Fields where the folded change set does not match the file it came from. */
export function differingFields(
  source: LegacyChangeSet,
  doc: ChangeSetDoc | undefined,
): string[] {
  if (doc === undefined) {
    return ["missing"];
  }

  return COMPARED_FIELDS.filter(
    (field) => JSON.stringify(source[field]) !== JSON.stringify(doc[field]),
  );
}

export type StateJsonVerification = {
  changeSets: { source: number; found: number };
  events: { source: number; found: number };
  validations: { source: number; found: number };
  /** Change sets whose folded state differs from the file. */
  mismatches: Array<{ changeSetId: string; fields: string[] }>;
  ok: boolean;
};

/**
 * Compare the log with the `state.json` it was imported from: that every
 * change set, event and validation in the file is in the log, and that each
 * change set folds to the state the file holds.
 */
export async function verifyStateJson(
  engine: Engine,
  state: AgentRuntimeState,
): Promise<StateJsonVerification> {
  const result: StateJsonVerification = {
    changeSets: { source: 0, found: 0 },
    events: { source: 0, found: 0 },
    validations: { source: 0, found: 0 },
    mismatches: [],
    ok: true,
  };

  for (const changeSet of Object.values(state.changeSets)) {
    const doc = await engine.doc<ChangeSetDoc>(changeSetKey(changeSet.id));
    const counts = await engine.select<{ id: string; n: number }>(
      "SELECT json_extract(body, '$.eventId') AS id, COUNT(*) AS n FROM entries " +
        "WHERE scope = ? GROUP BY json_extract(body, '$.eventId')",
      changeSetKey(changeSet.id),
    );
    const events = new Map(counts.map(({ id, n }) => [id, n]));
    const validations = await importedValidations(engine, changeSet.id);

    result.changeSets.source += 1;
    result.changeSets.found += doc === undefined ? 0 : 1;
    result.events.source += changeSet.events.length;
    for (const event of changeSet.events) {
      const remaining = events.get(event.id) ?? 0;
      if (remaining > 0) {
        result.events.found += 1;
        events.set(event.id, remaining - 1);
      }
    }
    result.validations.source += changeSet.testsRun.length;
    result.validations.found += changeSet.testsRun.filter((validation) =>
      validations.has(validation.id),
    ).length;

    const fields = differingFields(changeSet, doc);
    if (fields.length > 0) {
      result.mismatches.push({ changeSetId: changeSet.id, fields });
    }
  }

  result.ok =
    result.mismatches.length === 0 &&
    result.changeSets.found === result.changeSets.source &&
    result.events.found === result.events.source &&
    result.validations.found === result.validations.source;

  return result;
}

function parseJson(text: string): unknown {
  if (text.length === 0) {
    return undefined;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function withoutUndefined<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(
    Object.entries(value).filter(([, field]) => field !== undefined),
  ) as T;
}

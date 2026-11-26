import type { Entry } from "../../engine/entry.js";
import type { ApplyContext, RuleSet, SqlRunner } from "../../engine/fold/rules.js";
import { holderAt, leaseIn } from "../lease/leaseRules.js";
import {
  type ChangeSetDoc,
  type ChangeSetLinks,
  KNOWN_EVENT_KINDS,
  LEDGER_PREFIX,
  PROJECT_PREFIX,
  changeSetKey,
  parseLedgerTarget,
} from "./ledgerTypes.js";
import { isTerminal, suggest } from "./lifecycle.js";

const KNOWN_KINDS: ReadonlySet<string> = new Set(KNOWN_EVENT_KINDS);

/** Kind of an entry that undoes an earlier one. */
export const REVERT_KIND = "revert";
const LINK_FIELDS = ["branch", "pr", "ticket", "worktree"] as const;

/** Fields of a `meta` body that are copied onto the change set as given. */
const META_TEXT_FIELDS = [
  "projectId",
  "title",
  "goal",
  "source",
  "riskLevel",
  "obsidianPath",
  "createdAt",
  "reviewSummary",
  "rollbackNotes",
] as const;

/** When the recorded thing happened: the action time if given, else the write time. */
export function entryTime(entry: Entry): string {
  return entry.cause.actionTs ?? entry.ts;
}

function emptyDoc(id: string): ChangeSetDoc {
  return {
    id,
    projectId: "",
    title: id,
    goal: "",
    source: "unknown",
    status: "created",
    riskLevel: "medium",
    createdAt: "",
    updatedAt: "",
    obsidianPath: "",
    plan: [],
    filesChanged: [],
    memoryUpdates: [],
    links: {},
  };
}

function later(a: string, b: string): string {
  return a > b ? a : b;
}

/** Links already on the change set win: a link is copied on first sight only. */
function withLinks(links: ChangeSetLinks, source: Record<string, unknown>): ChangeSetLinks {
  let merged = links;
  for (const field of LINK_FIELDS) {
    const value = source[field];
    if (merged[field] === undefined && typeof value === "string" && value.length > 0) {
      merged = { ...merged, [field]: value };
    }
  }

  return merged;
}

function applyMeta(doc: ChangeSetDoc, entry: Entry, ctx: ApplyContext): ChangeSetDoc {
  if (ctx.conflict && ctx.head !== undefined) {
    // Two writers set meta without seeing each other. The later one in log
    // order wins and the other stays visible as a conflict.
    ctx.recordConflict();
  }

  const body = entry.body;
  const next: ChangeSetDoc = { ...doc };
  for (const field of META_TEXT_FIELDS) {
    const value = body[field];
    if (typeof value === "string") {
      next[field] = value;
    }
  }
  if (isRecord(body.deploymentImpact)) {
    next.deploymentImpact = body.deploymentImpact as ChangeSetDoc["deploymentImpact"];
  }
  if (isRecord(body.modelTrace)) {
    next.modelTrace = body.modelTrace as ChangeSetDoc["modelTrace"];
  }
  if (Array.isArray(body.memoryUpdates)) {
    next.memoryUpdates = body.memoryUpdates as ChangeSetDoc["memoryUpdates"];
  }
  if (isRecord(body.links)) {
    // An explicit link replaces one picked up from an event's cause.
    const explicit: ChangeSetLinks = {};
    for (const field of LINK_FIELDS) {
      const value = body.links[field];
      if (typeof value === "string" && value.length > 0) {
        explicit[field] = value;
      }
    }
    next.links = { ...next.links, ...explicit };
  }
  if (body.orphanRoot === true) {
    ctx.flag("orphan-root");
  }

  return next;
}

function applyStatus(doc: ChangeSetDoc, entry: Entry, ctx: ApplyContext): ChangeSetDoc {
  const to = entry.body.status;
  if (typeof to !== "string" || to.length === 0) {
    ctx.flag("invalid-status");

    return doc;
  }
  const reverting = entry.kind === REVERT_KIND;
  if (isTerminal(doc.status) && !reverting) {
    // Recorded, but a closed or abandoned change set stays that way. Only an
    // explicit revert of the close reopens it.
    ctx.flag("after-terminal", { from: doc.status, to });

    return doc;
  }
  if (ctx.conflict && ctx.head !== undefined) {
    ctx.recordConflict();
  }
  if (!reverting && suggest(doc.status, to) === "off-lifecycle") {
    ctx.flag("off-lifecycle", { from: doc.status, to });
  }

  const next: ChangeSetDoc = { ...doc, status: to };
  if (reverting && !isTerminal(to)) {
    delete next.closedAt;
    delete next.reviewSummary;
  }
  if (isTerminal(to)) {
    next.closedAt = entryTime(entry);
    const summary = entry.body.reviewSummary ?? entry.body.text;
    if (typeof summary === "string") {
      next.reviewSummary = summary;
    }
  }

  return next;
}

function applyPlan(doc: ChangeSetDoc, entry: Entry): ChangeSetDoc {
  const item = entry.body.item;
  if (typeof item !== "string") {
    return doc;
  }
  if (entry.kind === REVERT_KIND) {
    return { ...doc, plan: withoutLast(doc.plan, item) };
  }

  return { ...doc, plan: [...doc.plan, item] };
}

function applyFile(doc: ChangeSetDoc, entry: Entry): ChangeSetDoc {
  const path = entry.body.path;
  if (typeof path !== "string") {
    return doc;
  }
  if (entry.kind === REVERT_KIND) {
    return { ...doc, filesChanged: withoutLast(doc.filesChanged, path) };
  }

  return doc.filesChanged.includes(path)
    ? doc
    : { ...doc, filesChanged: [...doc.filesChanged, path] };
}

function withoutLast(items: readonly string[], item: string): string[] {
  const index = items.lastIndexOf(item);

  return index === -1 ? [...items] : [...items.slice(0, index), ...items.slice(index + 1)];
}

/**
 * Fold rules for `ledger/<change set>/<part>`.
 *
 * - `events` and `validations` append. Their history is the entries
 *   themselves, so nothing is copied into the document.
 * - `plan` appends an item; `files` appends a path once.
 * - `meta` is a put.
 * - `status` is last writer by log order.
 *
 * Nothing is refused. An unknown kind, a transition outside the suggested
 * lifecycle, and a status change after close are stored and flagged.
 */
export const ledgerRules: RuleSet = {
  prefix: LEDGER_PREFIX,
  version: "2",
  apply: (entry, ctx) => {
    const parsed = parseLedgerTarget(entry.target);
    if (parsed === null) {
      ctx.flag("unknown-target");

      return;
    }
    if (!KNOWN_KINDS.has(entry.kind)) {
      ctx.flag("unknown-kind", { kind: entry.kind });
    }

    const key = changeSetKey(parsed.changeSetId);
    const current =
      (ctx.store.getDoc(key) as ChangeSetDoc | undefined) ?? emptyDoc(parsed.changeSetId);
    const at = entryTime(entry);
    let doc: ChangeSetDoc = {
      ...current,
      updatedAt: later(current.updatedAt, at),
      links: withLinks(current.links, entry.cause),
    };

    switch (parsed.leaf) {
      case "meta":
        doc = applyMeta(doc, entry, ctx);
        break;
      case "status":
        doc = applyStatus(doc, entry, ctx);
        break;
      case "plan":
        doc = applyPlan(doc, entry);
        break;
      case "files":
        doc = applyFile(doc, entry);
        break;
      case "events":
      case "validations":
        break;
      default:
        ctx.flag("unknown-target", { part: parsed.leaf });
    }

    if (doc.createdAt === "") {
      doc = { ...doc, createdAt: at };
    }
    flagHeldResources(entry, parsed.changeSetId, doc, ctx);
    ctx.store.putDoc(key, doc);
  },
  tables: {
    schema: [
      `CREATE TABLE IF NOT EXISTS changesets(
         id TEXT PRIMARY KEY,
         project_id TEXT NOT NULL,
         title TEXT NOT NULL,
         status TEXT NOT NULL,
         risk TEXT NOT NULL,
         source TEXT NOT NULL,
         created_at TEXT NOT NULL,
         updated_at TEXT NOT NULL,
         closed_at TEXT,
         branch TEXT,
         pr TEXT,
         ticket TEXT,
         worktree TEXT
       ) WITHOUT ROWID`,
      `CREATE INDEX IF NOT EXISTS changesets_project ON changesets(project_id, created_at)`,
      `CREATE INDEX IF NOT EXISTS changesets_status ON changesets(status, created_at)`,
      `CREATE INDEX IF NOT EXISTS changesets_branch ON changesets(branch) WHERE branch IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS changesets_pr ON changesets(pr) WHERE pr IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS changesets_ticket ON changesets(ticket) WHERE ticket IS NOT NULL`,
    ],
    names: ["changesets"],
    onDoc: mirrorChangeSet,
  },
};

/**
 * Leases are advisory, so a write to a change set someone else holds goes
 * through. It is flagged, so the timeline shows that it happened. A lease on
 * the change set itself (`cs/<id>`) and one on its branch both count.
 */
function flagHeldResources(
  entry: Entry,
  changeSetId: string,
  doc: ChangeSetDoc,
  ctx: ApplyContext,
): void {
  const resources = [`cs/${changeSetId}`];
  if (doc.links.branch !== undefined) {
    resources.push(`branch/${doc.links.branch}`);
  }
  for (const resource of resources) {
    const holder = holderAt(leaseIn(ctx.store, resource), entry.ts);
    if (holder !== null && holder !== entry.writer) {
      ctx.flag("writes-to-held-resource", { resource, holder });

      return;
    }
  }
}

function mirrorChangeSet(sql: SqlRunner, key: string, value: unknown): void {
  const id = key.slice(LEDGER_PREFIX.length + 1);
  // The change set's links apply to every entry under it, so a query by
  // branch or pull request finds its whole timeline.
  sql.run("DELETE FROM scope_links WHERE scope = ?", key);
  if (value === undefined) {
    sql.run("DELETE FROM changesets WHERE id = ?", id);

    return;
  }
  const doc = value as ChangeSetDoc;
  for (const field of LINK_FIELDS) {
    const link = doc.links[field];
    if (link !== undefined) {
      sql.run("INSERT INTO scope_links(scope, name, value) VALUES (?, ?, ?)", key, field, link);
    }
  }
  sql.run(
    `INSERT INTO changesets(
       id, project_id, title, status, risk, source, created_at, updated_at, closed_at,
       branch, pr, ticket, worktree
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       project_id = excluded.project_id, title = excluded.title, status = excluded.status,
       risk = excluded.risk, source = excluded.source, created_at = excluded.created_at,
       updated_at = excluded.updated_at, closed_at = excluded.closed_at,
       branch = excluded.branch, pr = excluded.pr, ticket = excluded.ticket,
       worktree = excluded.worktree`,
    id,
    doc.projectId,
    doc.title,
    doc.status,
    doc.riskLevel,
    doc.source,
    doc.createdAt,
    doc.updatedAt,
    doc.closedAt ?? null,
    doc.links.branch ?? null,
    doc.links.pr ?? null,
    doc.links.ticket ?? null,
    doc.links.worktree ?? null,
  );
}

/** `project/<id>` is a put of the project manifest. */
export const projectRules: RuleSet = {
  prefix: PROJECT_PREFIX,
  version: "1",
  apply: (entry, ctx) => {
    const manifest = entry.body.manifest;
    if (!isRecord(manifest)) {
      ctx.flag("invalid-manifest");

      return;
    }
    if (ctx.conflict && ctx.head !== undefined) {
      ctx.recordConflict();
    }
    ctx.store.putDoc(entry.target, manifest);
  },
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

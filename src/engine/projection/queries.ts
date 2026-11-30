import { RuntimeError } from "../../util/errors.js";
import type { Cause, Entry, EntryBody, Tier } from "../entry.js";
import type { Conflict, Flag, SqlValue } from "../fold/rules.js";
import { type Projection, toConflict, toFlag } from "./projection.js";

/**
 * Filters over the projected entries. Every field narrows the result; none is
 * required except `limit`.
 */
export type EntryQuery = {
  /** Targets starting with this string, for example `docs/`. */
  prefix?: string;
  /**
   * Targets directly under this path: scope `docs/d1` holds `docs/d1/notes`
   * and its siblings. Indexed in log order, so this is
   * the cheap way to page one record's history.
   */
  scope?: string;
  target?: string;
  kinds?: readonly string[];
  /** Kinds to leave out. */
  excludeKinds?: readonly string[];
  writer?: string;
  client?: string;
  session?: string;
  host?: string;
  branch?: string;
  pr?: string;
  sha?: string;
  ticket?: string;
  /** Action time at or after this ISO timestamp. */
  since?: string;
  /** Action time before this ISO timestamp. */
  until?: string;
  /** Only entries ordered after this entry. */
  sinceEntry?: string;
  /** Full-text match over entry bodies (SQLite FTS5 syntax). */
  text?: string;
  /** Only entries carrying a flag, or one specific flag reason. */
  flagged?: boolean | string;
  /** Leave out entries marked private. */
  excludePrivate?: boolean;
  /** `asc` is oldest first. `desc` is newest first, which is how "last N" is read. */
  order?: "asc" | "desc";
  limit: number;
  /** Continue from the page that returned this cursor. */
  cursor?: string;
};

/** An entry as the projection holds it. */
export type ProjectedEntry = {
  entry: Entry;
  /** The clock the entry is ordered at. Differs from `entry.clock` after a rebase. */
  orderedClock: number;
  /** Reasons this entry was flagged, if any. */
  flags: string[];
};

export type EntryPage = {
  entries: ProjectedEntry[];
  /** Pass back as `cursor` for the next page. Null when there is no more. */
  cursor: string | null;
};

type EntryRow = {
  id: string;
  writer: string;
  seq: number;
  clock: number;
  rebased_from: number | null;
  ts: string;
  kind: string;
  target: string;
  base: string | null;
  tier: Tier;
  private: number;
  idem_key: string;
  parents: string;
  cause: string;
  body: string;
  flag_reasons: string | null;
};

type CursorKey = [clock: number, writer: string, seq: number];

const MAX_LIMIT = 1000;

const ENTRY_COLUMNS = `e.id, e.writer, e.seq, e.clock, e.rebased_from, e.ts, e.kind, e.target,
  e.base, e.tier, e.private, e.idem_key, e.parents, e.cause, e.body,
  (SELECT group_concat(reason, char(10)) FROM flags f WHERE f.entry_id = e.id) AS flag_reasons`;

/** Page through entries in log order, or newest first. */
export function queryEntries(projection: Projection, query: EntryQuery): EntryPage {
  const where: string[] = [];
  const params: SqlValue[] = [];
  const add = (clause: string, ...values: SqlValue[]) => {
    where.push(clause);
    params.push(...values);
  };

  if (query.target !== undefined) {
    add("e.target = ?", query.target);
  }
  if (query.scope !== undefined) {
    add("e.scope = ?", query.scope);
  }
  if (query.prefix !== undefined && query.prefix.length > 0) {
    add("e.target >= ? AND e.target < ?", query.prefix, upperBound(query.prefix));
  }
  addList(add, "e.kind IN", query.kinds);
  addList(add, "e.kind NOT IN", query.excludeKinds);

  const equals: Array<[column: string, value: string | undefined]> = [
    ["e.writer", query.writer],
    ["e.client", query.client],
    ["e.session", query.session],
    ["e.host", query.host],
    ["e.sha", query.sha],
  ];
  for (const [column, value] of equals) {
    if (value !== undefined) {
      add(`${column} = ?`, value);
    }
  }
  // A link matches an entry that carries it, and every entry under a scope
  // that is linked to it.
  const linked: Array<[name: "branch" | "pr" | "ticket", value: string | undefined]> = [
    ["branch", query.branch],
    ["pr", query.pr],
    ["ticket", query.ticket],
  ];
  for (const [name, value] of linked) {
    if (value !== undefined) {
      add(
        `(e.${name} = ? OR e.scope IN (SELECT scope FROM scope_links WHERE name = '${name}' AND value = ?))`,
        value,
        value,
      );
    }
  }

  if (query.since !== undefined) {
    add("e.action_ts >= ?", query.since);
  }
  if (query.until !== undefined) {
    add("e.action_ts < ?", query.until);
  }
  if (query.text !== undefined && query.text.trim().length > 0) {
    add("e.id IN (SELECT entry_id FROM fts WHERE fts MATCH ?)", query.text);
  }
  if (query.flagged === true) {
    add("EXISTS (SELECT 1 FROM flags f WHERE f.entry_id = e.id)");
  } else if (typeof query.flagged === "string") {
    add("EXISTS (SELECT 1 FROM flags f WHERE f.entry_id = e.id AND f.reason = ?)", query.flagged);
  }
  if (query.excludePrivate === true) {
    add("e.private = 0");
  }

  const descending = query.order === "desc";
  const after = (key: CursorKey) => {
    add(
      descending
        ? "(e.clock, e.writer, e.seq) < (?, ?, ?)"
        : "(e.clock, e.writer, e.seq) > (?, ?, ?)",
      ...key,
    );
  };

  if (query.sinceEntry !== undefined) {
    const anchor = projection.get<{ clock: number; writer: string; seq: number }>(
      "SELECT clock, writer, seq FROM entries WHERE id = ?",
      query.sinceEntry,
    );
    if (anchor === undefined) {
      throw new RuntimeError(`Unknown since-entry anchor: ${query.sinceEntry}`, "unknown-entry");
    }
    add("(e.clock, e.writer, e.seq) > (?, ?, ?)", anchor.clock, anchor.writer, anchor.seq);
  }
  if (query.cursor !== undefined) {
    after(decodeCursor(query.cursor));
  }

  const limit = Math.max(1, Math.min(MAX_LIMIT, Math.floor(query.limit)));
  const direction = descending ? "DESC" : "ASC";
  const sql =
    `SELECT ${ENTRY_COLUMNS} FROM entries e` +
    (where.length > 0 ? ` WHERE ${where.join(" AND ")}` : "") +
    ` ORDER BY e.clock ${direction}, e.writer ${direction}, e.seq ${direction} LIMIT ?`;

  // One extra row tells whether there is another page.
  const rows = projection.all<EntryRow>(sql, ...params, limit + 1);
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];

  return {
    entries: page.map(toProjectedEntry),
    cursor:
      rows.length > limit && last !== undefined
        ? encodeCursor([last.clock, last.writer, last.seq])
        : null,
  };
}

export function getEntry(projection: Projection, id: string): ProjectedEntry | null {
  const row = projection.get<EntryRow>(
    `SELECT ${ENTRY_COLUMNS} FROM entries e WHERE e.id = ?`,
    id,
  );

  return row === undefined ? null : toProjectedEntry(row);
}

export function countEntries(
  projection: Projection,
  filter: { prefix?: string; scope?: string; target?: string } = {},
): number {
  if (filter.target !== undefined) {
    return count(projection, "SELECT COUNT(*) AS n FROM entries WHERE target = ?", filter.target);
  }
  if (filter.scope !== undefined) {
    return count(projection, "SELECT COUNT(*) AS n FROM entries WHERE scope = ?", filter.scope);
  }
  if (filter.prefix !== undefined) {
    return count(
      projection,
      "SELECT COUNT(*) AS n FROM entries WHERE target >= ? AND target < ?",
      filter.prefix,
      upperBound(filter.prefix),
    );
  }

  return count(projection, "SELECT COUNT(*) AS n FROM entries");
}

/** Documents whose key starts with `prefix`, in key order. */
export function listDocs<T = unknown>(
  projection: Projection,
  prefix: string,
): Array<{ key: string; value: T }> {
  return projection
    .all<{ key: string; value: string }>(
      "SELECT key, value FROM docs WHERE key >= ? AND key < ? ORDER BY key",
      prefix,
      upperBound(prefix),
    )
    .map((row) => ({ key: row.key, value: JSON.parse(row.value) as T }));
}

export function listConflicts(
  projection: Projection,
  filter: { prefix?: string; openOnly?: boolean; entryId?: string } = {},
): Conflict[] {
  const where: string[] = [];
  const params: SqlValue[] = [];
  if (filter.entryId !== undefined) {
    where.push("entry_id = ?");
    params.push(filter.entryId);
  }
  if (filter.prefix !== undefined) {
    where.push("target >= ? AND target < ?");
    params.push(filter.prefix, upperBound(filter.prefix));
  }
  if (filter.openOnly === true) {
    where.push("resolved_by IS NULL");
  }

  return projection
    .all<Parameters<typeof toConflict>[0]>(
      "SELECT entry_id, target, expected_base, actual_head, resolved_by FROM conflicts" +
        (where.length > 0 ? ` WHERE ${where.join(" AND ")}` : "") +
        " ORDER BY target, entry_id",
      ...params,
    )
    .map(toConflict);
}

export function listFlags(
  projection: Projection,
  filter: { entryId?: string; reason?: string } = {},
): Flag[] {
  const where: string[] = [];
  const params: SqlValue[] = [];
  if (filter.entryId !== undefined) {
    where.push("entry_id = ?");
    params.push(filter.entryId);
  }
  if (filter.reason !== undefined) {
    where.push("reason = ?");
    params.push(filter.reason);
  }

  return projection
    .all<Parameters<typeof toFlag>[0]>(
      "SELECT entry_id, reason, detail FROM flags" +
        (where.length > 0 ? ` WHERE ${where.join(" AND ")}` : "") +
        " ORDER BY entry_id, reason",
      ...params,
    )
    .map(toFlag);
}

export type WriterRecord = {
  writer: string;
  client: string;
  session: string;
  host: string;
  lastSeq: number;
  lastSeen: string;
};

export function listWriters(projection: Projection): WriterRecord[] {
  return projection
    .all<{
      writer: string;
      client: string;
      session: string;
      host: string;
      last_seq: number;
      last_seen: string;
    }>("SELECT writer, client, session, host, last_seq, last_seen FROM writers ORDER BY writer")
    .map((row) => ({
      writer: row.writer,
      client: row.client,
      session: row.session,
      host: row.host,
      lastSeq: row.last_seq,
      lastSeen: row.last_seen,
    }));
}

function toProjectedEntry(row: EntryRow): ProjectedEntry {
  return {
    entry: {
      id: row.id,
      writer: row.writer,
      seq: row.seq,
      clock: row.rebased_from ?? row.clock,
      parents: JSON.parse(row.parents) as string[],
      ts: row.ts,
      kind: row.kind,
      target: row.target,
      base: row.base,
      tier: row.tier,
      private: row.private === 1,
      idemKey: row.idem_key,
      cause: JSON.parse(row.cause) as Cause,
      body: JSON.parse(row.body) as EntryBody,
    },
    orderedClock: row.clock,
    flags: row.flag_reasons === null ? [] : row.flag_reasons.split("\n").sort(),
  };
}

function addList(
  add: (clause: string, ...values: SqlValue[]) => void,
  operator: string,
  values: readonly string[] | undefined,
): void {
  if (values !== undefined && values.length > 0) {
    add(`${operator} (${values.map(() => "?").join(", ")})`, ...values);
  }
}

/** Smallest string greater than every string that starts with `prefix`. */
function upperBound(prefix: string): string {
  return `${prefix}\u{10ffff}`;
}

function count(projection: Projection, sql: string, ...params: SqlValue[]): number {
  return projection.get<{ n: number }>(sql, ...params)?.n ?? 0;
}

function encodeCursor(key: CursorKey): string {
  return Buffer.from(JSON.stringify(key), "utf8").toString("base64url");
}

function decodeCursor(cursor: string): CursorKey {
  try {
    const [clock, writer, seq] = JSON.parse(
      Buffer.from(cursor, "base64url").toString("utf8"),
    ) as CursorKey;
    if (typeof clock === "number" && typeof writer === "string" && typeof seq === "number") {
      return [clock, writer, seq];
    }
  } catch {
    // Fall through to the error below.
  }
  throw new RuntimeError("Invalid cursor.", "invalid-cursor");
}

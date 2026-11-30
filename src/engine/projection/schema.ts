/**
 * SQLite schema for the projection. Everything here is derived from the log
 * and can be deleted and rebuilt, so a schema change is handled by bumping
 * the version and refolding, not by migrating rows.
 */
export const SCHEMA_VERSION = "3";

export const ENGINE_TABLES = [
  "entries",
  "fts",
  "heads",
  "docs",
  "conflicts",
  "flags",
  "writers",
  "segments",
  "writer_stamps",
  "rebase_map",
  "scope_links",
] as const;

export const ENGINE_SCHEMA: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS meta(
     key TEXT PRIMARY KEY,
     value TEXT NOT NULL
   ) WITHOUT ROWID`,

  // Poll cursors track local arrival, which survives refolds in a different log order.
  // Rebuild removes mappings only for entries that are actually gone.
  `CREATE TABLE IF NOT EXISTS arrivals(
     position INTEGER PRIMARY KEY AUTOINCREMENT,
     id TEXT NOT NULL UNIQUE
   )`,

  // One row per known entry. `clock` is the clock the entry is ordered at;
  // `rebased_from` keeps the written clock when a rebase moved it.
  `CREATE TABLE IF NOT EXISTS entries(
     id TEXT PRIMARY KEY,
     writer TEXT NOT NULL,
     client TEXT NOT NULL,
     session TEXT NOT NULL,
     host TEXT NOT NULL,
     seq INTEGER NOT NULL,
     clock INTEGER NOT NULL,
     rebased_from INTEGER,
     ts TEXT NOT NULL,
     action_ts TEXT NOT NULL,
     kind TEXT NOT NULL,
     target TEXT NOT NULL,
     scope TEXT NOT NULL,
     base TEXT,
     tier TEXT NOT NULL,
     private INTEGER NOT NULL,
     idem_key TEXT NOT NULL,
     parents TEXT NOT NULL,
     cause TEXT NOT NULL,
     body TEXT NOT NULL,
     branch TEXT,
     pr TEXT,
     sha TEXT,
     ticket TEXT,
     worktree TEXT,
     frozen INTEGER NOT NULL DEFAULT 0
   )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS entries_writer_seq ON entries(writer, seq)`,
  `CREATE INDEX IF NOT EXISTS entries_order ON entries(clock, writer, seq)`,
  `CREATE INDEX IF NOT EXISTS entries_target ON entries(target, clock, writer, seq)`,
  `CREATE INDEX IF NOT EXISTS entries_scope ON entries(scope, clock, writer, seq)`,
  `CREATE INDEX IF NOT EXISTS entries_kind ON entries(kind, clock, writer, seq)`,
  `CREATE INDEX IF NOT EXISTS entries_action_ts ON entries(action_ts)`,
  `CREATE INDEX IF NOT EXISTS entries_host ON entries(host, clock, writer, seq)`,
  `CREATE INDEX IF NOT EXISTS entries_session ON entries(session, clock, writer, seq)`,
  `CREATE INDEX IF NOT EXISTS entries_branch ON entries(branch, clock, writer, seq)
     WHERE branch IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS entries_pr ON entries(pr, clock, writer, seq)
     WHERE pr IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS entries_sha ON entries(sha, clock, writer, seq)
     WHERE sha IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS entries_ticket ON entries(ticket, clock, writer, seq)
     WHERE ticket IS NOT NULL`,

  `CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(entry_id UNINDEXED, text)`,

  `CREATE TABLE IF NOT EXISTS heads(
     target TEXT PRIMARY KEY,
     entry_id TEXT NOT NULL,
     clock INTEGER NOT NULL
   ) WITHOUT ROWID`,

  // Current state per document key, as the rule sets fold it.
  `CREATE TABLE IF NOT EXISTS docs(
     key TEXT PRIMARY KEY,
     prefix TEXT NOT NULL,
     value TEXT NOT NULL
   ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS docs_prefix ON docs(prefix, key)`,

  `CREATE TABLE IF NOT EXISTS conflicts(
     entry_id TEXT PRIMARY KEY,
     target TEXT NOT NULL,
     expected_base TEXT,
     actual_head TEXT,
     resolved_by TEXT
   ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS conflicts_open ON conflicts(target) WHERE resolved_by IS NULL`,

  `CREATE TABLE IF NOT EXISTS flags(
     entry_id TEXT NOT NULL,
     reason TEXT NOT NULL,
     detail TEXT,
     PRIMARY KEY(entry_id, reason)
   ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS flags_reason ON flags(reason)`,

  `CREATE TABLE IF NOT EXISTS writers(
     writer TEXT PRIMARY KEY,
     client TEXT NOT NULL,
     session TEXT NOT NULL,
     host TEXT NOT NULL,
     last_seq INTEGER NOT NULL,
     last_seen TEXT NOT NULL
   ) WITHOUT ROWID`,

  // How far each segment has been read, so catching up reads only what is new.
  `CREATE TABLE IF NOT EXISTS segments(
     writer TEXT NOT NULL,
     seq_start INTEGER NOT NULL,
     next_offset INTEGER NOT NULL,
     closed INTEGER NOT NULL,
     PRIMARY KEY(writer, seq_start)
   ) WITHOUT ROWID`,
  `CREATE TABLE IF NOT EXISTS writer_stamps(
     writer TEXT PRIMARY KEY,
     stamp TEXT NOT NULL
   ) WITHOUT ROWID`,

  // Links a rule set attaches to everything under a scope (a branch, a pull
  // request, a ticket). An entry is found by a link when its own cause
  // carries it or its scope does, so one link reads across records.
  `CREATE TABLE IF NOT EXISTS scope_links(
     scope TEXT NOT NULL,
     name TEXT NOT NULL,
     value TEXT NOT NULL,
     PRIMARY KEY(scope, name)
   ) WITHOUT ROWID`,
  `CREATE INDEX IF NOT EXISTS scope_links_value ON scope_links(name, value)`,

  // Clocks handed out by rebase records that have not been frozen yet.
  `CREATE TABLE IF NOT EXISTS rebase_map(
     entry_id TEXT PRIMARY KEY,
     clock INTEGER NOT NULL
   ) WITHOUT ROWID`,
];

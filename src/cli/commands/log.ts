import { type Command } from "commander";

import { changeSetKey } from "../../consumers/ledger/ledgerTypes.js";
import type { Engine } from "../../engine/engine.js";
import type { EntryPage, EntryQuery, ProjectedEntry } from "../../engine/projection/queries.js";
import type { Runtime } from "../../runtime/createRuntime.js";
import { ConfigError, RuntimeError } from "../../util/errors.js";
import { withRuntime } from "../runtime.js";

type LogQueryOptions = {
  prefix?: string;
  target?: string;
  scope?: string;
  changeSet?: string;
  kind?: string[];
  writer?: string;
  client?: string;
  session?: string;
  host?: string;
  branch?: string;
  pr?: string;
  sha?: string;
  ticket?: string;
  since?: string;
  until?: string;
  sinceEntry?: string;
  text?: string;
  flagged?: string | boolean;
  last?: string;
  limit: string;
  cursor?: string;
  json?: boolean;
};

/** The event log, or a clear error when state is still a `state.json`. */
export function requireEngine(runtime: Runtime): Engine {
  if (runtime.engine === undefined) {
    throw new ConfigError(
      'This command needs the event log. Set state.type to "log" in the config ' +
        "and import the existing file with `engzero import state-json`.",
      "needs-event-log",
    );
  }

  return runtime.engine;
}

export function addLogSubcommand(program: Command): void {
  const log = program.command("log").description("Read the event log");

  log
    .command("query")
    .description("Page through log entries, oldest first")
    .option("--change-set <id>", "Entries of one change set")
    .option("--prefix <prefix>", "Targets starting with this string")
    .option("--target <target>", "One exact target")
    .option("--scope <scope>", "Targets directly under this path")
    .option("--kind <kind...>", "Only these kinds")
    .option("--writer <writer>", "Entries by one writer id")
    .option("--client <client>", "Entries by one client, such as claude or cli")
    .option("--session <session>", "Entries by one session")
    .option("--host <host>", "Entries written on one machine")
    .option("--branch <branch>", "Entries written on a branch")
    .option("--pr <pr>", "Entries linked to a pull request")
    .option("--sha <sha>", "Entries written at a commit")
    .option("--ticket <ticket>", "Entries linked to a ticket")
    .option("--since <time>", "Action time at or after this ISO timestamp")
    .option("--until <time>", "Action time before this ISO timestamp")
    .option("--since-entry <id>", "Entries ordered after this entry")
    .option("--text <query>", "Full-text match over entry bodies")
    .option("--flagged [reason]", "Only flagged entries, optionally with one reason")
    .option("--last <count>", "The most recent entries instead of the first page")
    .option("--limit <count>", "Page size", "50")
    .option("--cursor <cursor>", "Continue from a previous page")
    .option("--json", "Print entries as JSON")
    .action(async (options: LogQueryOptions) => {
      const query = toEntryQuery(options);
      const page = await withRuntime((runtime) => requireEngine(runtime).query(query));
      // "Last N" is read newest first and shown oldest first.
      const shown: EntryPage =
        query.order === "desc" ? { ...page, entries: [...page.entries].reverse() } : page;

      console.log(formatEntryPage(shown, options));
    });
}

export function toEntryQuery(options: LogQueryOptions): EntryQuery {
  const count = (value: string, label: string): number => {
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 1) {
      throw new RuntimeError(
        `Invalid ${label}: ${value}. Expected a positive whole number.`,
        "invalid-count",
      );
    }

    return parsed;
  };
  const last = options.last === undefined ? undefined : count(options.last, "--last");

  const query: EntryQuery = {
    limit: last ?? count(options.limit, "--limit"),
    order: last === undefined ? "asc" : "desc",
  };
  const copy = [
    "prefix",
    "target",
    "writer",
    "client",
    "session",
    "host",
    "branch",
    "pr",
    "sha",
    "ticket",
    "since",
    "until",
    "sinceEntry",
    "text",
    "cursor",
  ] as const;
  for (const field of copy) {
    const value = options[field];
    if (value !== undefined) {
      query[field] = value;
    }
  }
  const scope =
    options.changeSet === undefined ? options.scope : changeSetKey(options.changeSet);
  if (scope !== undefined) {
    query.scope = scope;
  }
  if (options.kind !== undefined && options.kind.length > 0) {
    query.kinds = options.kind;
  }
  if (options.flagged !== undefined && options.flagged !== false) {
    query.flagged = options.flagged;
  }

  return query;
}

export function formatEntryPage(page: EntryPage, options: { json?: boolean } = {}): string {
  if (options.json) {
    return JSON.stringify(page, null, 2);
  }
  if (page.entries.length === 0) {
    return "No entries found.";
  }

  const lines = page.entries.map(formatEntryLine);
  if (page.cursor !== null) {
    lines.push(`More: --cursor ${page.cursor}`);
  }

  return lines.join("\n");
}

function formatEntryLine(item: ProjectedEntry): string {
  const { entry } = item;
  const text = typeof entry.body.text === "string" ? entry.body.text.split("\n")[0] : "";
  const flags = item.flags.length === 0 ? "" : `  (flagged: ${item.flags.join(", ")})`;

  return [
    entry.cause.actionTs ?? entry.ts,
    entry.id,
    entry.writer,
    entry.kind,
    entry.target,
    `${text}${flags}`,
  ].join("\t");
}

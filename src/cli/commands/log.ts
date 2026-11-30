import { type Command } from "commander";

import { changeSetKey } from "../../consumers/ledger/ledgerTypes.js";
import type { EmitInput } from "../../engine/engine.js";
import type { EntryBody, Tier } from "../../engine/entry.js";
import type { EntryPage, EntryQuery, ProjectedEntry } from "../../engine/projection/queries.js";
import { RuntimeError } from "../../util/errors.js";
import { cliWriteOptions, readJsonStdin, withEngzero } from "../runtime.js";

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
      const page = await withEngzero((ez) => ez.query(query));
      // "Last N" is read newest first and shown oldest first.
      const shown: EntryPage =
        query.order === "desc" ? { ...page, entries: [...page.entries].reverse() } : page;

      console.log(formatEntryPage(shown, options));
    });

  log
    .command("emit")
    .description("Append one entry given as a JSON object on stdin")
    .option("--json", "Print the result as JSON")
    .action(async (options: { json?: boolean }) => {
      const input = toEmitInput(await readJsonStdin());
      const result = await withEngzero((ez) => ez.emit(input));

      if (options.json) {
        console.log(JSON.stringify(result, null, 2));

        return;
      }
      const lines = [
        result.duplicate
          ? `Already written: ${result.entry.id}`
          : `Appended ${result.entry.id} to ${result.entry.target} (seq ${result.entry.seq})`,
      ];
      if (result.flags.length > 0) {
        lines.push(`Recorded and flagged: ${result.flags.map((flag) => flag.reason).join(", ")}`);
      }
      if (result.conflict !== null) {
        lines.push("Conflict: written without having seen the current head.");
      }
      console.log(lines.join("\n"));
    });
}

const TIERS: readonly string[] = ["ephemeral", "session", "durable"];

/**
 * Check the shape of an entry given on stdin. Kind and target are open; only
 * what the engine itself needs is checked.
 */
export function toEmitInput(fields: Record<string, unknown>): EmitInput {
  const text = (name: string): string => {
    const value = fields[name];
    if (typeof value !== "string" || value.length === 0) {
      throw new RuntimeError(`"${name}" must be a non-empty string.`, "invalid-json-stdin");
    }

    return value;
  };
  const object = (name: string): Record<string, unknown> | undefined => {
    const value = fields[name];
    if (value === undefined) {
      return undefined;
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new RuntimeError(`"${name}" must be an object.`, "invalid-json-stdin");
    }

    return value as Record<string, unknown>;
  };

  const input: EmitInput = {
    target: text("target"),
    kind: text("kind"),
    ...cliWriteOptions(fields, { jsonStdin: true }),
  };
  const body = object("body");
  if (body !== undefined) {
    input.body = body as EntryBody;
  }
  if (fields.base !== undefined) {
    if (fields.base !== null && typeof fields.base !== "string") {
      throw new RuntimeError('"base" must be an entry id or null.', "invalid-json-stdin");
    }
    input.base = fields.base;
  }
  if (fields.parents !== undefined) {
    if (!Array.isArray(fields.parents) || !fields.parents.every((id) => typeof id === "string")) {
      throw new RuntimeError('"parents" must be an array of entry ids.', "invalid-json-stdin");
    }
    input.parents = fields.parents as string[];
  }
  if (fields.tier !== undefined) {
    if (typeof fields.tier !== "string" || !TIERS.includes(fields.tier)) {
      throw new RuntimeError(`"tier" must be one of: ${TIERS.join(", ")}.`, "invalid-json-stdin");
    }
    input.tier = fields.tier as Tier;
  }

  return input;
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

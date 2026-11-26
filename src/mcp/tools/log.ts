import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";

import { formatEntryPage } from "../../cli/commands/log.js";
import { changeSetKey } from "../../consumers/ledger/ledgerTypes.js";
import type { EntryQuery } from "../../engine/projection/queries.js";
import { toolResult } from "../errors.js";
import {
  READ_ONLY,
  type ToolContext,
  WRITES,
  type WriteArgs,
  mcpWriteOptions,
  writeOptionsShape,
} from "../server.js";

type QueryArgs = Omit<EntryQuery, "limit" | "order" | "scope"> & {
  changeSetId?: string;
  scope?: string;
  last?: number;
  limit?: number;
};

export function registerLogTools(server: McpServer, { ez, handle }: ToolContext): void {
  server.registerTool(
    "log_query",
    {
      title: "Query the log",
      description:
        "Page through log entries with filters. Answers questions like 'what was decided on " +
        "this branch', 'what happened to this pull request across change sets', and 'what " +
        "has been written since entry X'. Use `last` for the most recent entries.",
      inputSchema: z.object({
        changeSetId: z.string().optional().describe("Entries of one change set."),
        prefix: z.string().optional().describe("Targets starting with this string."),
        target: z.string().optional(),
        scope: z.string().optional(),
        kinds: z.array(z.string()).optional(),
        writer: z.string().optional(),
        client: z.string().optional(),
        session: z.string().optional(),
        host: z.string().optional(),
        branch: z.string().optional(),
        pr: z.string().optional(),
        sha: z.string().optional(),
        ticket: z.string().optional(),
        since: z.string().optional().describe("Action time at or after this ISO timestamp."),
        until: z.string().optional().describe("Action time before this ISO timestamp."),
        sinceEntry: z.string().optional().describe("Only entries ordered after this entry id."),
        text: z.string().optional().describe("Full-text match over entry bodies."),
        flagged: z
          .union([z.boolean(), z.string()])
          .optional()
          .describe("true for any flagged entry, or one flag reason."),
        last: z.number().int().min(1).max(500).optional(),
        limit: z.number().int().min(1).max(500).optional().describe("Page size. Defaults to 50."),
        cursor: z.string().optional(),
      }),
      annotations: READ_ONLY,
    },
    handle(async (args: QueryArgs) => {
      const { changeSetId, last, limit, scope, ...filters } = args;
      const page = await ez.query({
        ...filters,
        ...(changeSetId === undefined
          ? scope === undefined
            ? {}
            : { scope }
          : { scope: changeSetKey(changeSetId) }),
        limit: last ?? limit ?? 50,
        order: last === undefined ? "asc" : "desc",
      });
      // "Last N" is read newest first and returned oldest first.
      const shown = last === undefined ? page : { ...page, entries: [...page.entries].reverse() };

      return toolResult(formatEntryPage(shown), shown);
    }),
  );

  server.registerTool(
    "log_read",
    {
      title: "Read a target",
      description: "Current folded state and head entry of a target.",
      inputSchema: z.object({ target: z.string().min(1) }),
      annotations: READ_ONLY,
    },
    handle(async ({ target }: { target: string }) => {
      const result = await ez.read(target);

      return toolResult(
        result.head === null ? `${target}: no entries` : `${target}: head ${result.head.entryId}`,
        result,
      );
    }),
  );

  server.registerTool(
    "log_history",
    {
      title: "History of a target",
      description: "A target's entries, newest first.",
      inputSchema: z.object({
        target: z.string().min(1),
        limit: z.number().int().min(1).max(500).optional(),
        cursor: z.string().optional(),
      }),
      annotations: READ_ONLY,
    },
    handle(async (args: { target: string; limit?: number; cursor?: string }) => {
      const page = await ez.history(args.target, { limit: args.limit, cursor: args.cursor });

      return toolResult(formatEntryPage(page), page);
    }),
  );

  server.registerTool(
    "log_emit",
    {
      title: "Append an entry",
      description:
        "Append an entry to any target. Prefer the change_set_* tools for change sets; this " +
        "is for targets they do not cover. The log never rejects: what the rules make of the " +
        "entry comes back as flags and a conflict.",
      inputSchema: z.object({
        target: z.string().min(1),
        kind: z.string().min(1),
        body: z.record(z.string(), z.unknown()).optional(),
        base: z.string().nullable().optional().describe("Head you observed. Defaults to current."),
        parents: z.array(z.string()).optional(),
        tier: z.enum(["ephemeral", "session", "durable"]).optional(),
        ...writeOptionsShape,
      }),
      annotations: WRITES,
    },
    handle(
      async (
        args: WriteArgs & {
          target: string;
          kind: string;
          body?: Record<string, unknown>;
          base?: string | null;
          parents?: string[];
          tier?: "ephemeral" | "session" | "durable";
        },
      ) => {
        const { idemKey: _idemKey, actionTs: _actionTs, private: _private, ...entry } = args;
        const result = await ez.emit({ ...entry, ...mcpWriteOptions(args) });

        return toolResult(
          result.duplicate
            ? `Already written: ${result.entry.id}`
            : `Appended ${result.entry.id} to ${result.entry.target}`,
          result,
        );
      },
    ),
  );

  server.registerTool(
    "log_revert",
    {
      title: "Revert an entry",
      description:
        "Undo an entry by writing one that compensates for it. Nothing is deleted. If the " +
        "target has been written to since, the result carries a conflict.",
      inputSchema: z.object({
        entryId: z.string().min(1),
        idemKey: writeOptionsShape.idemKey,
      }),
      annotations: WRITES,
    },
    handle(async (args: { entryId: string; idemKey?: string }) => {
      const result = await ez.revert(args.entryId, {
        cause: { via: "mcp" },
        ...(args.idemKey === undefined ? {} : { idemKey: args.idemKey }),
      });

      return toolResult(`Reverted ${args.entryId} with ${result.entry.id}`, result);
    }),
  );
}

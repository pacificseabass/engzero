import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";

import {
  formatChangeSet,
  formatChangeSetCreate,
  formatChangeSetList,
  formatChangeSetUpdate,
  latestFlags,
} from "../../cli/formatters.js";
import type { ChangeSet } from "../../consumers/ledger/ledgerTypes.js";
import { ChangeSetNotFoundError, RuntimeError } from "../../util/errors.js";
import { toolResult } from "../errors.js";
import {
  READ_ONLY,
  type ToolContext,
  WRITES,
  type WriteArgs,
  mcpWriteOptions,
  writeOptionsShape,
} from "../server.js";

const id = z.string().min(1).describe("Change set id, for example cs_20260201_abc123.");

/**
 * The result of a write: the change set as it now stands, and what the rules
 * flagged about the write. A flag is information, not a failure.
 */
function updated(changeSet: ChangeSet) {
  return toolResult(formatChangeSetUpdate(changeSet), {
    changeSet,
    flags: latestFlags(changeSet),
  });
}

export function registerChangeSetTools(
  server: McpServer,
  { ez, config, handle }: ToolContext,
): void {
  server.registerTool(
    "change_set_list",
    {
      title: "List change sets",
      description:
        "List change sets without their timelines. Filter by project, status, branch, pull " +
        "request or ticket to find the change set for the work at hand.",
      inputSchema: z.object({
        projectId: z.string().optional(),
        status: z.string().optional(),
        branch: z.string().optional(),
        pr: z.string().optional(),
        ticket: z.string().optional(),
      }),
      annotations: READ_ONLY,
    },
    handle(
      async (filter: {
        projectId?: string;
        status?: string;
        branch?: string;
        pr?: string;
        ticket?: string;
      }) => {
        const changeSets = await ez.changeSets.list(filter);

        return toolResult(formatChangeSetList(changeSets), { changeSets });
      },
    ),
  );

  server.registerTool(
    "change_set_show",
    {
      title: "Show a change set",
      description:
        "Show a change set with its most recent events (20 by default). `eventCount` is the " +
        "total; pass `eventsCursor` back as `cursor` to read the page before.",
      inputSchema: z.object({
        id,
        last: z.number().int().min(1).max(500).optional().describe("How many recent events."),
        all: z.boolean().optional().describe("Return the whole timeline. Can be large."),
        cursor: z.string().optional().describe("`eventsCursor` from a previous call."),
      }),
      annotations: READ_ONLY,
    },
    handle(async (args: { id: string; last?: number; all?: boolean; cursor?: string }) => {
      const found =
        args.cursor === undefined
          ? await ez.changeSets.get(args.id, args.all === true ? { all: true } : { last: args.last })
          : await olderPage(args);
      if (found === null) {
        throw new ChangeSetNotFoundError(`Change set not found: ${args.id}`);
      }

      return toolResult(formatChangeSet(found), { changeSet: found });
    }),
  );

  const olderPage = async (args: { id: string; last?: number; cursor?: string }) => {
    const current = await ez.changeSets.get(args.id, { last: 1 });
    if (current === null) {
      return null;
    }
    const page = await ez.changeSets.events(args.id, { limit: args.last, cursor: args.cursor });

    return { ...current, events: page.events, eventsCursor: page.cursor };
  };

  server.registerTool(
    "change_set_create",
    {
      title: "Create a change set",
      description:
        "Start a change set for a piece of work. Link it to the branch, pull request or " +
        "ticket if you know them, so it can be found again from those.",
      inputSchema: z.object({
        goal: z.string().min(1).describe("What this change set should achieve."),
        projectId: z.string().optional().describe("Defaults to the configured default project."),
        title: z.string().optional().describe("Short title. Defaults to the goal."),
        riskLevel: z.enum(["low", "medium", "high"]).optional(),
        source: z.string().optional().describe("Where the change set originates. Defaults to mcp."),
        branch: z.string().optional(),
        pr: z.string().optional(),
        ticket: z.string().optional(),
        ...writeOptionsShape,
      }),
      annotations: WRITES,
    },
    handle(
      async (
        args: WriteArgs & {
          goal: string;
          projectId?: string;
          title?: string;
          riskLevel?: "low" | "medium" | "high";
          source?: string;
          branch?: string;
          pr?: string;
          ticket?: string;
        },
      ) => {
        const projectId = args.projectId ?? config.projects.defaultProjectId;
        if (projectId === undefined) {
          throw new RuntimeError(
            "No projectId given and no default project is configured.",
            "project-required",
          );
        }
        const links = Object.fromEntries(
          Object.entries({ branch: args.branch, pr: args.pr, ticket: args.ticket }).filter(
            ([, value]) => value !== undefined,
          ),
        );
        const created = await ez.changeSets.create(
          {
            projectId,
            goal: args.goal,
            title: args.title,
            riskLevel: args.riskLevel,
            source: args.source ?? "mcp",
            ...(Object.keys(links).length > 0 ? { links } : {}),
          },
          mcpWriteOptions(args),
        );

        return toolResult(formatChangeSetCreate(created), { changeSet: created, flags: [] });
      },
    ),
  );

  server.registerTool(
    "change_set_set_status",
    {
      title: "Set a change set's status",
      description:
        "Move a change set to a new status. The usual path is created, planning, executing, " +
        "validating, ready_for_review, deployed. Any status is accepted: a move off that path " +
        "is recorded and comes back in `flags` as off-lifecycle. It is not an error.",
      inputSchema: z.object({ id, status: z.string().min(1), ...writeOptionsShape }),
      annotations: WRITES,
    },
    handle(async (args: WriteArgs & { id: string; status: string }) =>
      updated(await ez.changeSets.setStatus(args.id, args.status, mcpWriteOptions(args))),
    ),
  );

  server.registerTool(
    "change_set_add_event",
    {
      title: "Append an event",
      description:
        "Journal something on a change set: a note, decision, handoff, hold, release, lesson " +
        "or review_finding. Other types are accepted and flagged as unrecognized. Put " +
        "structured details in `data` instead of encoding them in the message.",
      inputSchema: z.object({
        id,
        message: z.string().min(1),
        type: z.string().min(1).optional().describe("Defaults to note."),
        data: z.record(z.string(), z.unknown()).optional(),
        ...writeOptionsShape,
      }),
      annotations: WRITES,
    },
    handle(
      async (
        args: WriteArgs & {
          id: string;
          message: string;
          type?: string;
          data?: Record<string, unknown>;
        },
      ) =>
        updated(
          await ez.changeSets.appendEvent(
            args.id,
            {
              type: args.type ?? "note",
              message: args.message,
              ...(args.data === undefined ? {} : { data: args.data }),
            },
            mcpWriteOptions(args),
          ),
        ),
    ),
  );

  server.registerTool(
    "change_set_add_plan_item",
    {
      title: "Add a plan item",
      description: "Append one item to a change set's plan.",
      inputSchema: z.object({ id, item: z.string().min(1), ...writeOptionsShape }),
      annotations: WRITES,
    },
    handle(async (args: WriteArgs & { id: string; item: string }) =>
      updated(await ez.changeSets.addPlanItem(args.id, args.item, mcpWriteOptions(args))),
    ),
  );

  server.registerTool(
    "change_set_add_file_changed",
    {
      title: "Record a changed file",
      description: "Record that a file was changed. Recording the same path again is harmless.",
      inputSchema: z.object({ id, path: z.string().min(1), ...writeOptionsShape }),
      annotations: { ...WRITES, idempotentHint: true },
    },
    handle(async (args: WriteArgs & { id: string; path: string }) =>
      updated(await ez.changeSets.addFileChanged(args.id, args.path, mcpWriteOptions(args))),
    ),
  );

  server.registerTool(
    "change_set_add_validation",
    {
      title: "Record a validation",
      description:
        "Record the result of a test, build, lint or other check. `verdict` is what the check " +
        "concluded; `runnerExit` is the process exit code, which is a separate fact.",
      inputSchema: z.object({
        id,
        kind: z.string().min(1).describe("For example test, build, lint, manual."),
        verdict: z.string().min(1).describe("For example passed, failed, skipped."),
        summary: z.string().min(1),
        command: z.string().optional(),
        runnerExit: z.number().int().nullable().optional(),
        reason: z.string().optional(),
        executedBy: z.string().optional(),
        reportedBy: z.string().optional(),
        evidenceUri: z.string().optional(),
        sha: z.string().optional(),
        ...writeOptionsShape,
      }),
      annotations: WRITES,
    },
    handle(
      async (
        args: WriteArgs & {
          id: string;
          kind: string;
          verdict: string;
          summary: string;
          command?: string;
          runnerExit?: number | null;
          reason?: string;
          executedBy?: string;
          reportedBy?: string;
          evidenceUri?: string;
          sha?: string;
        },
      ) => {
        const { id: changeSetId, idemKey: _idemKey, actionTs: _actionTs, private: _private, ...validation } = args;

        return updated(
          await ez.changeSets.addValidation(changeSetId, validation, mcpWriteOptions(args)),
        );
      },
    ),
  );

  server.registerTool(
    "change_set_close",
    {
      title: "Close a change set",
      description: "Close a change set with a review summary of what was done.",
      inputSchema: z.object({ id, summary: z.string().min(1), ...writeOptionsShape }),
      annotations: WRITES,
    },
    handle(async (args: WriteArgs & { id: string; summary: string }) =>
      updated(await ez.changeSets.close(args.id, args.summary, mcpWriteOptions(args))),
    ),
  );
}

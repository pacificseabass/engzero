import { type Command } from "commander";

import type {
  ChangeSet,
  ChangeSetSummary,
  RiskLevel,
} from "../../consumers/ledger/ledgerTypes.js";
import type { ChangeSetFilter } from "../../consumers/ledger/operations.js";
import { ChangeSetNotFoundError, RuntimeError } from "../../util/errors.js";
import { withRuntime } from "../runtime.js";

const STATUSES = [
  "created",
  "planning",
  "executing",
  "validating",
  "ready_for_review",
  "deployed",
  "failed",
  "closed",
] as const;

const EVENT_TYPES = [
  "created",
  "status_changed",
  "note",
  "plan_updated",
  "file_changed",
  "validation_recorded",
  "failure_recorded",
  "memory_written",
  "closed",
] as const;

const SOURCES = ["chat", "cli", "obsidian", "watcher", "manual"] as const;

const VALIDATION_KINDS = ["test", "build", "lint", "manual", "other"] as const;

const VALIDATION_STATUSES = ["passed", "failed", "skipped", "unknown"] as const;

type JsonOption = { json?: boolean };

export function addChangeSetSubcommand(program: Command): void {
  const changeSet = program
    .command("change-set")
    .description("Manage change sets");

  changeSet
    .command("create")
    .description("Create a change set")
    .requiredOption("--project <projectId>", "Owning project id")
    .requiredOption("--goal <goal>", "What this change set should achieve")
    .option("--title <title>", "Short title (defaults to the goal)")
    .option("--risk <risk>", "Risk level: low, medium, or high")
    .option("--source <source>", "Origin of the change set", "cli")
    .option("--json", "Print created change set as JSON")
    .action(
      async (options: {
        project: string;
        goal: string;
        title?: string;
        risk?: string;
        source: string;
        json?: boolean;
      }) => {
        const created = await withRuntime(({ changeSets }) =>
          changeSets.create({
            projectId: options.project,
            goal: options.goal,
            title: options.title,
            source: parseChoice(options.source, SOURCES, "source"),
            riskLevel:
              options.risk === undefined
                ? undefined
                : parseChoice<RiskLevel>(
                    options.risk,
                    ["low", "medium", "high"],
                    "risk level",
                  ),
          }),
        );

        console.log(formatChangeSetCreate(created, options));
      },
    );

  changeSet
    .command("list")
    .description("List change sets")
    .option("--project <projectId>", "Filter by project id")
    .option("--status <status>", "Filter by status")
    .option("--json", "Print change sets as JSON")
    .action(
      async (options: { project?: string; status?: string; json?: boolean }) => {
        const filter: ChangeSetFilter = {
          projectId: options.project,
          status:
            options.status === undefined
              ? undefined
              : parseChoice(options.status, STATUSES, "status"),
        };
        const found = await withRuntime(({ changeSets }) => changeSets.list(filter));

        console.log(formatChangeSetList(found, options));
      },
    );

  changeSet
    .command("show <id>")
    .description("Show a change set with its most recent events")
    .option("--last <count>", "How many of the most recent events to include", "20")
    .option("--all", "Include the whole timeline")
    .option("--cursor <cursor>", "Show the page of events before a previous page")
    .option("--json", "Print change set as JSON")
    .action(
      async (
        id: string,
        options: JsonOption & { last: string; all?: boolean; cursor?: string },
      ) => {
        const last = parseCount(options.last, "--last");
        const found = await withRuntime(async ({ changeSets }) => {
          if (options.cursor === undefined) {
            return changeSets.get(id, options.all === true ? { all: true } : { last });
          }
          // An older page: the same change set, with that page as its events.
          const current = await changeSets.get(id, { last: 1 });
          if (current === null) {
            return null;
          }
          const page = await changeSets.events(id, { limit: last, cursor: options.cursor });

          return { ...current, events: page.events, eventsCursor: page.cursor };
        });

        if (found === null) {
          throw new ChangeSetNotFoundError(`Change set not found: ${id}`);
        }

        console.log(formatChangeSet(found, options));
      },
    );

  changeSet
    .command("status <id> <status>")
    .description("Move a change set to a new status")
    .option("--json", "Print updated change set as JSON")
    .action(async (id: string, status: string, options: JsonOption) => {
      const next = parseChoice(status, STATUSES, "status");
      const updated = await withRuntime(({ changeSets }) => changeSets.setStatus(id, next));

      console.log(formatChangeSetUpdate(updated, options));
    });

  changeSet
    .command("event <id>")
    .description("Append an event to a change set")
    .requiredOption("--message <message>", "Event message")
    .option("--type <type>", "Event type", "note")
    .option("--json", "Print updated change set as JSON")
    .action(
      async (
        id: string,
        options: { message: string; type: string; json?: boolean },
      ) => {
        const type = parseChoice(options.type, EVENT_TYPES, "event type");
        const updated = await withRuntime(({ changeSets }) =>
          changeSets.appendEvent(id, { type, message: options.message }),
        );

        console.log(formatChangeSetUpdate(updated, options));
      },
    );

  const plan = changeSet.command("plan").description("Manage the plan");
  plan
    .command("add <id>")
    .description("Add a plan item")
    .requiredOption("--item <item>", "Plan item")
    .option("--json", "Print updated change set as JSON")
    .action(async (id: string, options: { item: string; json?: boolean }) => {
      const updated = await withRuntime(({ changeSets }) =>
        changeSets.addPlanItem(id, options.item),
      );

      console.log(formatChangeSetUpdate(updated, options));
    });

  const file = changeSet.command("file").description("Track changed files");
  file
    .command("add <id>")
    .description("Record a changed file")
    .requiredOption("--path <path>", "File path")
    .option("--json", "Print updated change set as JSON")
    .action(async (id: string, options: { path: string; json?: boolean }) => {
      const updated = await withRuntime(({ changeSets }) =>
        changeSets.addFileChanged(id, options.path),
      );

      console.log(formatChangeSetUpdate(updated, options));
    });

  const validation = changeSet
    .command("validation")
    .description("Record validation runs");
  validation
    .command("add <id>")
    .description("Record a validation result")
    .requiredOption("--kind <kind>", "Validation kind")
    .requiredOption("--status <status>", "Validation status")
    .requiredOption("--summary <summary>", "Validation summary")
    .option("--command <command>", "Command that was run")
    .option("--json", "Print updated change set as JSON")
    .action(
      async (
        id: string,
        options: {
          kind: string;
          status: string;
          summary: string;
          command?: string;
          json?: boolean;
        },
      ) => {
        const validation = {
          kind: parseChoice(options.kind, VALIDATION_KINDS, "validation kind"),
          status: parseChoice(options.status, VALIDATION_STATUSES, "validation status"),
          summary: options.summary,
          command: options.command,
        };
        const updated = await withRuntime(({ changeSets }) =>
          changeSets.addValidation(id, validation),
        );

        console.log(formatChangeSetUpdate(updated, options));
      },
    );

  changeSet
    .command("close <id>")
    .description("Close a change set with a review summary")
    .requiredOption("--summary <summary>", "Review summary")
    .option("--json", "Print closed change set as JSON")
    .action(async (id: string, options: { summary: string; json?: boolean }) => {
      const closed = await withRuntime(({ changeSets }) =>
        changeSets.close(id, options.summary),
      );

      console.log(formatChangeSetUpdate(closed, options));
    });
}

function parseCount(value: string, label: string): number {
  const count = Number(value);
  if (!Number.isInteger(count) || count < 1) {
    throw new RuntimeError(
      `Invalid ${label}: ${value}. Expected a positive whole number.`,
      "invalid-count",
    );
  }

  return count;
}

function parseChoice<T extends string>(
  value: string,
  allowed: readonly T[],
  label: string,
): T {
  if ((allowed as readonly string[]).includes(value)) {
    return value as T;
  }

  throw new RuntimeError(
    `Invalid ${label}: ${value}. Expected one of: ${allowed.join(", ")}.`,
    `invalid-${label.replace(/ /g, "-")}`,
  );
}

export function formatChangeSetCreate(
  changeSet: ChangeSet,
  options: JsonOption = {},
): string {
  if (options.json) {
    return JSON.stringify(changeSet, null, 2);
  }

  return [
    `Created change set: ${changeSet.id}`,
    `Note: ${changeSet.obsidianPath}`,
  ].join("\n");
}

export function formatChangeSetUpdate(
  changeSet: ChangeSet,
  options: JsonOption = {},
): string {
  if (options.json) {
    return JSON.stringify(changeSet, null, 2);
  }

  return `Updated change set: ${changeSet.id} (status: ${changeSet.status})`;
}

export function formatChangeSetList(
  changeSets: ChangeSetSummary[],
  options: JsonOption = {},
): string {
  if (options.json) {
    return JSON.stringify(changeSets, null, 2);
  }

  if (changeSets.length === 0) {
    return "No change sets found.";
  }

  return changeSets
    .map((changeSet) =>
      [
        changeSet.id,
        changeSet.status,
        changeSet.riskLevel,
        changeSet.projectId,
        changeSet.title,
      ].join("\t"),
    )
    .join("\n");
}

export function formatChangeSet(
  changeSet: ChangeSet,
  options: JsonOption = {},
): string {
  if (options.json) {
    return JSON.stringify(changeSet, null, 2);
  }

  const lines = [
    "Change Set",
    `  id: ${changeSet.id}`,
    `  title: ${changeSet.title}`,
    `  goal: ${changeSet.goal}`,
    `  project: ${changeSet.projectId}`,
    `  status: ${changeSet.status}`,
    `  risk: ${changeSet.riskLevel}`,
    `  source: ${changeSet.source}`,
    `  created: ${changeSet.createdAt}`,
    `  updated: ${changeSet.updatedAt}`,
  ];

  if (changeSet.closedAt !== undefined) {
    lines.push(`  closed: ${changeSet.closedAt}`);
  }

  lines.push(
    `  plan items: ${changeSet.plan.length}`,
    `  files changed: ${changeSet.filesChanged.length}`,
    `  validations: ${changeSet.validationCount ?? changeSet.testsRun.length}`,
    `  events: ${changeSet.eventCount ?? changeSet.events.length}`,
    `  note: ${changeSet.obsidianPath}`,
  );

  if (changeSet.reviewSummary !== undefined) {
    lines.push(`  review: ${changeSet.reviewSummary}`);
  }

  // The event log pages the timeline. The state.json backend never did, and
  // its output stays as it was.
  if (changeSet.eventCount !== undefined) {
    const links = Object.entries(changeSet.links ?? {});
    if (links.length > 0) {
      lines.push(`  links: ${links.map(([name, value]) => `${name}=${value}`).join(" ")}`);
    }
    lines.push(
      "",
      `Events (${changeSet.events.length} of ${changeSet.eventCount})`,
      ...changeSet.events.map(formatEventLine),
    );
    if (typeof changeSet.eventsCursor === "string") {
      lines.push(`Older events: --cursor ${changeSet.eventsCursor}`);
    }
  }

  return lines.join("\n");
}

function formatEventLine(event: ChangeSet["events"][number]): string {
  const flags =
    event.flags === undefined || event.flags.length === 0
      ? ""
      : `  (flagged: ${event.flags.join(", ")})`;

  return `  ${event.timestamp} [${event.type}] ${event.message}${flags}`;
}

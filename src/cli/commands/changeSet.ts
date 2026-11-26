import { type Command } from "commander";

import { RISK_LEVELS, type RiskLevel } from "../../consumers/ledger/ledgerTypes.js";
import type { ChangeSetFilter, NewValidation } from "../../consumers/ledger/operations.js";
import { ChangeSetNotFoundError, RuntimeError } from "../../util/errors.js";
import {
  type JsonOption,
  formatChangeSet,
  formatChangeSetCreate,
  formatChangeSetList,
  formatChangeSetUpdate,
} from "../formatters.js";
import {
  cliWriteOptions,
  pickString,
  requireValue,
  stdinFields,
  withEngzero,
} from "../runtime.js";

export {
  formatChangeSet,
  formatChangeSetCreate,
  formatChangeSetList,
  formatChangeSetUpdate,
} from "../formatters.js";

type StdinOption = { jsonStdin?: boolean };

const JSON_STDIN = "Read the values as one JSON object from stdin instead of flags";

/**
 * Change-set commands. Kinds, statuses and validation kinds are not checked
 * against a list here: the ledger stores whatever is given and flags what it
 * does not recognize.
 */
export function addChangeSetSubcommand(program: Command): void {
  const changeSet = program
    .command("change-set")
    .description("Manage change sets");

  const create = changeSet
    .command("create")
    .description("Create a change set")
    .option("--project <projectId>", "Owning project id")
    .option("--goal <goal>", "What this change set should achieve")
    .option("--title <title>", "Short title (defaults to the goal)")
    .option("--risk <risk>", "Risk level: low, medium, or high")
    .option("--source <source>", "Origin of the change set", "cli")
    .option("--branch <branch>", "Branch the work happens on")
    .option("--pr <pr>", "Pull request the work belongs to")
    .option("--ticket <ticket>", "Ticket the work belongs to")
    .option("--json-stdin", JSON_STDIN)
    .option("--json", "Print created change set as JSON")
    .action(
      async (
        options: JsonOption &
          StdinOption & {
            project?: string;
            goal?: string;
            title?: string;
            risk?: string;
            source: string;
            branch?: string;
            pr?: string;
            ticket?: string;
          },
      ) => {
        const fields = await stdinFields(options);
        const projectId = requireValue(
          create,
          pickString(fields, "projectId", pickString(fields, "project", options.project)),
          "--project <projectId>",
        );
        const goal = requireValue(create, pickString(fields, "goal", options.goal), "--goal <goal>");
        const risk = pickString(fields, "riskLevel", pickString(fields, "risk", options.risk));
        const links = withoutUndefined({
          branch: pickString(fields, "branch", options.branch),
          pr: pickString(fields, "pr", options.pr),
          ticket: pickString(fields, "ticket", options.ticket),
        });

        const created = await withEngzero((ez) =>
          ez.changeSets.create(
            {
              projectId,
              goal,
              title: pickString(fields, "title", options.title),
              source: pickString(fields, "source", options.source) ?? "cli",
              riskLevel: risk === undefined ? undefined : parseRisk(risk),
              ...(Object.keys(links).length > 0 ? { links } : {}),
            },
            cliWriteOptions(fields, options),
          ),
        );

        console.log(formatChangeSetCreate(created, options));
      },
    );

  changeSet
    .command("list")
    .description("List change sets")
    .option("--project <projectId>", "Filter by project id")
    .option("--status <status>", "Filter by status")
    .option("--branch <branch>", "Filter by branch")
    .option("--pr <pr>", "Filter by pull request")
    .option("--ticket <ticket>", "Filter by ticket")
    .option("--json", "Print change sets as JSON")
    .action(
      async (
        options: JsonOption & {
          project?: string;
          status?: string;
          branch?: string;
          pr?: string;
          ticket?: string;
        },
      ) => {
        const filter: ChangeSetFilter = withoutUndefined({
          projectId: options.project,
          status: options.status,
          branch: options.branch,
          pr: options.pr,
          ticket: options.ticket,
        });
        const found = await withEngzero((ez) => ez.changeSets.list(filter));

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
        const found = await withEngzero(async ({ changeSets }) => {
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

  const status = changeSet
    .command("status <id> [status]")
    .description("Move a change set to a new status")
    .option("--json-stdin", JSON_STDIN)
    .option("--json", "Print updated change set as JSON")
    .action(
      async (id: string, given: string | undefined, options: JsonOption & StdinOption) => {
        const fields = await stdinFields(options);
        const next = requireValue(status, pickString(fields, "status", given), "<status>");
        const updated = await withEngzero((ez) =>
          ez.changeSets.setStatus(id, next, cliWriteOptions(fields, options)),
        );

        console.log(formatChangeSetUpdate(updated, options));
      },
    );

  const event = changeSet
    .command("event <id>")
    .description("Append an event to a change set")
    .option("--message <message>", "Event message")
    .option("--type <type>", "Event type", "note")
    .option("--json-stdin", JSON_STDIN)
    .option("--json", "Print updated change set as JSON")
    .action(
      async (
        id: string,
        options: JsonOption & StdinOption & { message?: string; type: string },
      ) => {
        const fields = await stdinFields(options);
        const message = requireValue(
          event,
          pickString(fields, "message", options.message),
          "--message <message>",
        );
        const data = fields.data;
        if (data !== undefined && (typeof data !== "object" || data === null || Array.isArray(data))) {
          throw new RuntimeError('"data" in --json-stdin must be an object.', "invalid-json-stdin");
        }

        const updated = await withEngzero((ez) =>
          ez.changeSets.appendEvent(
            id,
            {
              type: pickString(fields, "type", options.type) ?? "note",
              message,
              ...(data === undefined ? {} : { data: data as Record<string, unknown> }),
            },
            cliWriteOptions(fields, options),
          ),
        );

        console.log(formatChangeSetUpdate(updated, options));
      },
    );

  const plan = changeSet.command("plan").description("Manage the plan");
  const planAdd = plan
    .command("add <id>")
    .description("Add a plan item")
    .option("--item <item>", "Plan item")
    .option("--json-stdin", JSON_STDIN)
    .option("--json", "Print updated change set as JSON")
    .action(async (id: string, options: JsonOption & StdinOption & { item?: string }) => {
      const fields = await stdinFields(options);
      const item = requireValue(planAdd, pickString(fields, "item", options.item), "--item <item>");
      const updated = await withEngzero((ez) =>
        ez.changeSets.addPlanItem(id, item, cliWriteOptions(fields, options)),
      );

      console.log(formatChangeSetUpdate(updated, options));
    });

  const file = changeSet.command("file").description("Track changed files");
  const fileAdd = file
    .command("add <id>")
    .description("Record a changed file")
    .option("--path <path>", "File path")
    .option("--json-stdin", JSON_STDIN)
    .option("--json", "Print updated change set as JSON")
    .action(async (id: string, options: JsonOption & StdinOption & { path?: string }) => {
      const fields = await stdinFields(options);
      const path = requireValue(fileAdd, pickString(fields, "path", options.path), "--path <path>");
      const updated = await withEngzero((ez) =>
        ez.changeSets.addFileChanged(id, path, cliWriteOptions(fields, options)),
      );

      console.log(formatChangeSetUpdate(updated, options));
    });

  const validation = changeSet
    .command("validation")
    .description("Record validation runs");
  const validationAdd = validation
    .command("add <id>")
    .description("Record a validation result")
    .option("--kind <kind>", "Validation kind, for example test, build or lint")
    .option("--verdict <verdict>", "What the validation concluded, for example passed or failed")
    .option("--status <status>", "Older name for --verdict")
    .option("--summary <summary>", "Validation summary")
    .option("--command <command>", "Command that was run")
    .option("--runner-exit <code>", "Exit code of the runner, kept apart from the verdict")
    .option("--reason <reason>", "Why the verdict is what it is")
    .option("--executed-by <who>", "Who or what ran it")
    .option("--reported-by <who>", "Who or what is reporting it")
    .option("--evidence-uri <uri>", "Where the evidence can be found")
    .option("--sha <sha>", "Commit the validation ran against")
    .option("--json-stdin", JSON_STDIN)
    .option("--json", "Print updated change set as JSON")
    .action(
      async (
        id: string,
        options: JsonOption &
          StdinOption & {
            kind?: string;
            verdict?: string;
            status?: string;
            summary?: string;
            command?: string;
            runnerExit?: string;
            reason?: string;
            executedBy?: string;
            reportedBy?: string;
            evidenceUri?: string;
            sha?: string;
          },
      ) => {
        const fields = await stdinFields(options);
        const text = (name: string, flag: string | undefined) => pickString(fields, name, flag);
        const verdict = text("verdict", options.verdict) ?? text("status", options.status);
        const record: NewValidation = withoutUndefined({
          kind: requireValue(validationAdd, text("kind", options.kind), "--kind <kind>"),
          verdict: requireValue(validationAdd, verdict, "--verdict <verdict>"),
          summary: requireValue(validationAdd, text("summary", options.summary), "--summary <summary>"),
          command: text("command", options.command),
          logPath: text("logPath", undefined),
          reason: text("reason", options.reason),
          executedBy: text("executedBy", options.executedBy),
          reportedBy: text("reportedBy", options.reportedBy),
          evidenceUri: text("evidenceUri", options.evidenceUri),
          sha: text("sha", options.sha),
          runnerExit: parseRunnerExit(fields.runnerExit, options.runnerExit),
        });

        const updated = await withEngzero((ez) =>
          ez.changeSets.addValidation(id, record, cliWriteOptions(fields, options)),
        );

        console.log(formatChangeSetUpdate(updated, options));
      },
    );

  const close = changeSet
    .command("close <id>")
    .description("Close a change set with a review summary")
    .option("--summary <summary>", "Review summary")
    .option("--json-stdin", JSON_STDIN)
    .option("--json", "Print closed change set as JSON")
    .action(async (id: string, options: JsonOption & StdinOption & { summary?: string }) => {
      const fields = await stdinFields(options);
      const summary = requireValue(
        close,
        pickString(fields, "summary", options.summary),
        "--summary <summary>",
      );
      const closed = await withEngzero((ez) =>
        ez.changeSets.close(id, summary, cliWriteOptions(fields, options)),
      );

      console.log(formatChangeSetUpdate(closed, options));
    });
}

function parseRisk(value: string): RiskLevel {
  if ((RISK_LEVELS as readonly string[]).includes(value)) {
    return value as RiskLevel;
  }

  throw new RuntimeError(
    `Invalid risk level: ${value}. Expected one of: ${RISK_LEVELS.join(", ")}.`,
    "invalid-risk-level",
  );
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

function parseRunnerExit(fromStdin: unknown, flag: string | undefined): number | null | undefined {
  if (fromStdin === null || typeof fromStdin === "number") {
    return fromStdin;
  }
  if (flag === undefined) {
    return undefined;
  }
  const code = Number(flag);
  if (!Number.isInteger(code)) {
    throw new RuntimeError(
      `Invalid --runner-exit: ${flag}. Expected a whole number.`,
      "invalid-runner-exit",
    );
  }

  return code;
}

function withoutUndefined<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(
    Object.entries(value).filter(([, field]) => field !== undefined),
  ) as T;
}

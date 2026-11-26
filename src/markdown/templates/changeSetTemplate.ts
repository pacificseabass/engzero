import type { MemoryUpdateRef } from "../../memory/memoryTypes.js";
import { renderFrontMatter } from "../frontmatter.js";
import { wikiLink } from "../links.js";

type RenderableEvent = {
  timestamp: string;
  type: string;
  message: string;
};

type RenderableValidation = {
  kind: string;
  status: string;
  summary: string;
  command?: string;
};

type RenderableDeploymentImpact = {
  hasDeploymentImpact: boolean;
  environments?: string[];
  summary?: string;
};

type RenderableModelTrace = {
  mode?: string;
  models?: Array<{ provider: string; model: string; role: string }>;
  summary?: string;
};

type RenderableConflict = {
  part: string;
  writer: string;
  value: string;
  at: string;
  over?: { writer: string; value: string };
};

/** Above this many, the note shows the first few and counts the rest. */
const CONFLICT_CALLOUT_LIMIT = 5;

/**
 * What the note needs from a change set. Kinds and statuses are open strings,
 * so both the `state.json` change set and the one folded from the log fit.
 */
export type RenderableChangeSet = {
  id: string;
  projectId: string;
  title: string;
  goal: string;
  source: string;
  status: string;
  riskLevel: string;
  createdAt: string;
  updatedAt: string;
  closedAt?: string;
  plan: string[];
  filesChanged: string[];
  testsRun: RenderableValidation[];
  events: RenderableEvent[];
  reviewSummary?: string;
  deploymentImpact?: RenderableDeploymentImpact;
  rollbackNotes?: string;
  memoryUpdates: MemoryUpdateRef[];
  modelTrace?: RenderableModelTrace;
  conflicts?: RenderableConflict[];
};

export function renderChangeSetTemplate(changeSet: RenderableChangeSet): string {
  const frontMatter = renderFrontMatter({
    type: "change-set",
    status: changeSet.status,
    created: changeSet.createdAt,
    updated: changeSet.updatedAt,
    closed: changeSet.closedAt,
    project_id: changeSet.projectId,
    change_set_id: changeSet.id,
    risk_level: changeSet.riskLevel,
    source: changeSet.source,
  });

  const body = [
    `# Change Set: ${changeSet.title}`,
    "",
    ...formatConflicts(changeSet.conflicts ?? []),
    "## Goal",
    "",
    changeSet.goal,
    "",
    "## Status",
    "",
    changeSet.status,
    "",
    "## Risk Level",
    "",
    changeSet.riskLevel,
    "",
    "## Plan",
    "",
    ...list(changeSet.plan, "No plan items yet."),
    "",
    "## Events",
    "",
    ...list(changeSet.events.map(formatEvent), "No events recorded."),
    "",
    "## Files Changed",
    "",
    ...list(changeSet.filesChanged, "No files changed."),
    "",
    "## Validation",
    "",
    ...list(changeSet.testsRun.map(formatValidation), "No validation recorded."),
    "",
    "## Deployment Impact",
    "",
    ...formatDeploymentImpact(changeSet.deploymentImpact),
    "",
    "## Rollback Notes",
    "",
    changeSet.rollbackNotes ?? "_None._",
    "",
    "## Memory Updates",
    "",
    ...list(changeSet.memoryUpdates.map(formatMemoryUpdate), "None yet."),
    "",
    "## Model Trace",
    "",
    ...formatModelTrace(changeSet.modelTrace),
    "",
    "## Review Summary",
    "",
    changeSet.reviewSummary ?? "_Pending._",
    "",
    "## Follow-Ups",
    "",
    "_None._",
    "",
  ];

  return `${frontMatter}\n${body.join("\n")}`;
}

/**
 * One callout per conflict, placed first so it is seen. Nothing is rendered
 * when there are none, which keeps every other note exactly as it was.
 */
function formatConflicts(conflicts: RenderableConflict[]): string[] {
  if (conflicts.length === 0) {
    return [];
  }
  const lines: string[] = [];
  for (const conflict of conflicts.slice(0, CONFLICT_CALLOUT_LIMIT)) {
    const over =
      conflict.over === undefined
        ? "an earlier write"
        : `\`${conflict.over.value}\` by ${conflict.over.writer}`;
    lines.push(
      `> [!warning] Conflict on ${conflict.part}`,
      `> \`${conflict.value}\` by ${conflict.writer} at ${conflict.at} was written without seeing ${over}.`,
      `> Both are recorded, and \`${conflict.value}\` is in effect. Write the ${conflict.part} again to settle it.`,
      "",
    );
  }
  const rest = conflicts.length - CONFLICT_CALLOUT_LIMIT;
  if (rest > 0) {
    lines.push(
      "> [!warning] More conflicts",
      `> ${rest} more open conflict${rest === 1 ? "" : "s"} on this change set.`,
      "",
    );
  }

  return lines;
}

function list(items: string[], emptyMessage: string): string[] {
  if (items.length === 0) {
    return [`_${emptyMessage}_`];
  }

  return items.map((item) => `- ${item}`);
}

function formatEvent(event: RenderableEvent): string {
  return `${event.timestamp} [${event.type}] ${event.message}`;
}

function formatValidation(validation: RenderableValidation): string {
  const command =
    validation.command === undefined ? "" : ` (\`${validation.command}\`)`;

  return `${validation.status} ${validation.kind} — ${validation.summary}${command}`;
}

function formatDeploymentImpact(impact: RenderableDeploymentImpact | undefined): string[] {
  if (impact === undefined) {
    return ["_Not assessed._"];
  }

  if (!impact.hasDeploymentImpact) {
    return ["No deployment impact."];
  }

  const lines = ["Has deployment impact."];
  if (impact.environments !== undefined && impact.environments.length > 0) {
    lines.push("", ...impact.environments.map((env) => `- ${env}`));
  }
  if (impact.summary !== undefined) {
    lines.push("", impact.summary);
  }

  return lines;
}

function formatMemoryUpdate(ref: MemoryUpdateRef): string {
  return `${ref.type}: ${ref.summary} (${wikiLink(ref.obsidianPath)})`;
}

function formatModelTrace(trace: RenderableModelTrace | undefined): string[] {
  if (trace === undefined) {
    return ["_None recorded._"];
  }

  const lines = [`Mode: ${trace.mode ?? "none"}`];
  for (const model of trace.models ?? []) {
    lines.push(`- ${model.role}: ${model.provider}/${model.model}`);
  }
  if (trace.summary !== undefined) {
    lines.push("", trace.summary);
  }

  return lines;
}

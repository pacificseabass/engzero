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

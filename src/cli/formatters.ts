import type { ChangeSet, ChangeSetSummary } from "../consumers/ledger/ledgerTypes.js";
import type { WriteNoteResult } from "../markdown/markdownWriter.js";
import type { ProjectManifest } from "../projects/projectTypes.js";

/**
 * Text and JSON renderings of what the services return. Shared by the CLI
 * commands and the MCP tools, which put the same one-line summaries beside
 * their structured results.
 */
export type JsonOption = { json?: boolean };

export function formatChangeSetCreate(changeSet: ChangeSet, options: JsonOption = {}): string {
  if (options.json) {
    return JSON.stringify(changeSet, null, 2);
  }

  return [`Created change set: ${changeSet.id}`, `Note: ${changeSet.obsidianPath}`].join("\n");
}

export function formatChangeSetUpdate(changeSet: ChangeSet, options: JsonOption = {}): string {
  if (options.json) {
    return JSON.stringify(changeSet, null, 2);
  }

  const lines = [`Updated change set: ${changeSet.id} (status: ${changeSet.status})`];
  const flags = latestFlags(changeSet);
  if (flags.length > 0) {
    // The write went through. This says what the rules noticed about it.
    lines.push(`Recorded and flagged: ${flags.join(", ")}`);
  }

  return lines.join("\n");
}

/** Flags on the newest event, which is the write that was just made. */
export function latestFlags(changeSet: ChangeSet): string[] {
  return changeSet.events[changeSet.events.length - 1]?.flags ?? [];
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

export function formatChangeSet(changeSet: ChangeSet, options: JsonOption = {}): string {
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
    for (const conflict of changeSet.conflicts ?? []) {
      const over =
        conflict.over === undefined
          ? "an earlier write"
          : `${conflict.over.value} by ${conflict.over.writer}`;
      lines.push(
        `  conflict on ${conflict.part}: ${conflict.value} by ${conflict.writer}, ` +
          `written without seeing ${over}`,
      );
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

export function formatProjectList(projects: ProjectManifest[], options: JsonOption = {}): string {
  if (options.json) {
    return JSON.stringify(projects, null, 2);
  }

  if (projects.length === 0) {
    return "No projects registered.";
  }

  return projects
    .map((project) =>
      [project.projectId, project.riskProfile, project.vaultNamespace, project.name].join("\t"),
    )
    .join("\n");
}

export function formatProjectInit(
  project: ProjectManifest,
  options: JsonOption = {},
  note?: WriteNoteResult,
): string {
  if (options.json) {
    return JSON.stringify(project, null, 2);
  }

  const lines = [`Created project: ${project.projectId}`];
  if (note !== undefined) {
    lines.push(`Manifest note: ${note.relativePath} (vault: ${note.vaultId})`);
  }

  return lines.join("\n");
}

export function formatProject(project: ProjectManifest, options: JsonOption = {}): string {
  if (options.json) {
    return JSON.stringify(project, null, 2);
  }

  return [
    "Project",
    `  id: ${project.projectId}`,
    `  name: ${project.name}`,
    `  type: ${project.projectType ?? "(none)"}`,
    `  memoryNamespace: ${project.memoryNamespace}`,
    `  vaultNamespace: ${project.vaultNamespace}`,
    `  riskProfile: ${project.riskProfile}`,
    `  repos: ${project.repos.length}`,
    `  deploymentTargets: ${project.deploymentTargets.length}`,
    `  toolsAllowed: ${project.toolsAllowed.length}`,
  ].join("\n");
}

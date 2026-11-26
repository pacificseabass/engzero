import { type Command } from "commander";

import { loadConfig } from "../../config/loadConfig.js";
import { type ImportResult, importStateJsonFile } from "../../runtime/importStateJson.js";

export function addImportSubcommand(program: Command): void {
  const group = program
    .command("import")
    .description("Bring existing state into the event log");

  group
    .command("state-json <path>")
    .description("Replay a state.json file into the event log. Safe to run again.")
    .option("--host <name>", "Machine the file came from (defaults to this one)")
    .option("--json", "Print the import report as JSON")
    .action(async (path: string, options: { host?: string; json?: boolean }) => {
      const result = await importStateJsonFile(await loadConfig(), path, { host: options.host });

      console.log(formatImportResult(result, options));
      if (result.report.mismatches.length > 0) {
        process.exitCode = 1;
      }
    });
}

export function formatImportResult(result: ImportResult, options: { json?: boolean } = {}): string {
  if (options.json) {
    return JSON.stringify(result, null, 2);
  }

  const { report, notes } = result;
  const { source, written } = report;
  const lines = [
    `Imported ${result.sourcePath} as ${result.writer}`,
    `  source: ${source.projects} projects, ${source.changeSets} change sets, ` +
      `${source.events} events, ${source.validations} validations`,
    written.entries === 0
      ? "  written: nothing new (already imported)"
      : `  written: ${written.entries} entries (${written.lessons} lessons, ` +
        `${written.reconciled} added to match state)`,
    `  notes: ${notes.written} written`,
  ];
  if (report.projectsSkipped.length > 0) {
    lines.push(`  projects already registered: ${report.projectsSkipped.join(", ")}`);
  }
  if (report.orphanRoots.length > 0) {
    lines.push(`  flagged orphan-root for review: ${report.orphanRoots.join(", ")}`);
  }
  for (const failure of notes.failed) {
    lines.push(`  note not written for ${failure.id}: ${failure.reason}`);
  }
  for (const mismatch of report.mismatches) {
    lines.push(`  MISMATCH ${mismatch.changeSetId}: ${mismatch.fields.join(", ")}`);
  }

  return lines.join("\n");
}

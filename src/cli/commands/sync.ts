import { type Command } from "commander";

import type { CompactResult, SyncResult, SyncStatus } from "../../engine/engine.js";
import { RuntimeError } from "../../util/errors.js";
import { withEngzero } from "../runtime.js";

type JsonOption = { json?: boolean };

export function addSyncSubcommands(program: Command): void {
  program
    .command("compact")
    .description("Snapshot the log and delete raw segments the snapshot covers")
    .option("--retention-days <days>", "Keep covered segments at least this long")
    .option("--keep-segments", "Take the snapshot but delete nothing")
    .option("--json", "Print the result as JSON")
    .action(
      async (options: JsonOption & { retentionDays?: string; keepSegments?: boolean }) => {
        const retentionDays =
          options.retentionDays === undefined ? undefined : Number(options.retentionDays);
        if (retentionDays !== undefined && (!Number.isFinite(retentionDays) || retentionDays < 0)) {
          throw new RuntimeError(
            `Invalid --retention-days: ${options.retentionDays}. Expected a number of days.`,
            "invalid-retention",
          );
        }
        const result = await withEngzero((ez) =>
          ez.compact({ retentionDays, keepSegments: options.keepSegments }),
        );

        console.log(options.json ? JSON.stringify(result, null, 2) : formatCompactResult(result));
      },
    );

  const sync = program
    .command("sync")
    .description("Fold in what other processes and machines have written");

  sync
    .command("now", { isDefault: true })
    .description("Read new segments and snapshots from the log directory")
    .option("--json", "Print the result as JSON")
    .action(async (options: JsonOption) => {
      const result = await withEngzero((ez) => ez.sync());

      console.log(options.json ? JSON.stringify(result, null, 2) : formatSyncResult(result));
    });

  sync
    .command("status")
    .description("Show how far the index is behind the log directory, per writer")
    .option("--json", "Print the status as JSON")
    .action(async (options: JsonOption) => {
      const status = await withEngzero((ez) => ez.status());

      console.log(options.json ? JSON.stringify(status, null, 2) : formatSyncStatus(status));
    });
}

export function formatCompactResult(result: CompactResult): string {
  const lines = [
    result.snapshot === null
      ? "Nothing new to snapshot."
      : `Snapshot ${result.snapshot.id} at clock ${result.snapshot.clock}: ` +
        `${result.snapshot.covered} entries covered, ${result.snapshot.retained} kept as history`,
    `Segments deleted: ${result.prunedSegments}`,
  ];
  if (result.removedSnapshots > 0) {
    lines.push(`Older snapshots removed: ${result.removedSnapshots}`);
  }

  return lines.join("\n");
}

export function formatSyncResult(result: SyncResult): string {
  const parts = [`${result.entries} new entr${result.entries === 1 ? "y" : "ies"}`];
  if (result.refolded) {
    parts.push("index refolded");
  }
  if (result.rebased > 0) {
    parts.push(`${result.rebased} rebased above the snapshot`);
  }
  if (result.damaged > 0) {
    parts.push(`${result.damaged} unreadable line(s) skipped`);
  }

  return `Synced: ${parts.join(", ")}`;
}

export function formatSyncStatus(status: SyncStatus): string {
  const behind = status.writers.filter((writer) => writer.applied < writer.seen);
  const lines = [
    status.snapshot === null
      ? "Snapshot: none"
      : `Snapshot: ${status.snapshot.id} at clock ${status.snapshot.clock}, taken ${status.snapshot.takenAt}`,
    `Writers: ${status.writers.length} (${behind.length} behind)`,
    `Open conflicts: ${status.conflictsOpen}`,
  ];
  if (status.otherSnapshots > 0) {
    lines.push(`Other snapshots not yet covered: ${status.otherSnapshots}`);
  }
  for (const writer of behind) {
    lines.push(`  ${writer.writer}: applied ${writer.applied} of ${writer.seen}`);
  }

  return lines.join("\n");
}

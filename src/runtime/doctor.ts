import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import type { AgentRuntimeConfig } from "../config/configSchema.js";
import {
  IMPORT_TARGET,
  IMPORT_KIND,
  IMPORT_CLIENT,
  type ImportRecord,
  type StateJsonVerification,
  verifyStateJson,
} from "../consumers/ledger/importStateJson.js";
import type { EntryBody } from "../engine/entry.js";
import { JsonStateStore } from "../state/jsonStateStore.js";
import { RuntimeError, formatError } from "../util/errors.js";
import { createRuntime } from "./createRuntime.js";

export type DoctorReport = {
  state: { type: string; path: string };
  /** The writer this process would write as. Event log only. */
  writer?: string;
  counters?: Record<string, number>;
  /** Kinds the rules do not know by name, most frequent first. */
  unrecognizedKinds?: Array<{ kind: string; count: number }>;
  imports?: Array<ImportRecord & { importedAt: string }>;
  /** Entries written through shell arguments whose text looks mangled by the shell. */
  shellDamaged?: number;
  verification?: StateJsonVerification;
  /** Things worth acting on. Empty when all is well. */
  warnings: string[];
};

/**
 * Look over the configured state and report what a person should know:
 * counters, what was flagged and why, and whether an import is complete.
 */
export async function runDoctor(
  config: AgentRuntimeConfig,
  options: { stateJson?: string } = {},
): Promise<DoctorReport> {
  const report: DoctorReport = {
    state: { type: config.state.type, path: config.state.path },
    warnings: [],
  };
  const runtime = createRuntime(config);
  const engine = runtime.engine;
  if (engine === undefined) {
    report.warnings.push(
      'State is a state.json file. The event log is opt-in: set state.type to "log" and ' +
        "run `engzero import state-json` to move to it.",
    );

    return report;
  }

  try {
    const sync = await engine.sync();
    const counters = await engine.counters();
    report.writer = engine.writer;
    report.counters = counters;
    report.unrecognizedKinds = await engine.select<{ kind: string; count: number }>(
      "SELECT json_extract(detail, '$.kind') AS kind, COUNT(*) AS count FROM flags " +
        "WHERE reason = 'unknown-kind' GROUP BY kind ORDER BY count DESC, kind",
    );
    report.imports = [];
    const imports = await engine.query({
      target: IMPORT_TARGET, kinds: [IMPORT_KIND], client: IMPORT_CLIENT, limit: 100,
    });
    for (const { entry } of imports.entries) {
      if (isImportRecord(entry.body)) {
        report.imports.push({ ...entry.body, importedAt: entry.ts });
      } else {
        report.warnings.push(`Malformed import record ${entry.id}.`);
      }
    }

    const shellTexts = await engine.select<{ text: string }>(
      "SELECT json_extract(body, '$.text') AS text FROM entries " +
        "WHERE json_extract(cause, '$.via') = 'cli' AND json_type(body, '$.text') = 'text'",
    );
    report.shellDamaged = shellTexts.filter((row) => looksShellDamaged(row.text)).length;
    if (report.shellDamaged > 0) {
      report.warnings.push(
        `${report.shellDamaged} entr${report.shellDamaged === 1 ? "y" : "ies"} written through ` +
          "shell arguments contain a literal \\n, an unexpanded $VAR, or unbalanced quotes. " +
          "Pass text with --json-stdin or over MCP, where no shell touches it.",
      );
    }

    // A long claim whose holder has gone quiet looks held to everyone else.
    const quietHolders = await engine.select<{ resource: string; holder: string; last_seen: string }>(
      "SELECT l.resource, l.holder, w.last_seen FROM leases l JOIN writers w ON w.writer = l.holder " +
        "WHERE l.holder IS NOT NULL AND l.expires_at > ? AND w.last_seen < ?",
      new Date().toISOString(),
      new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString(),
    );
    for (const lease of quietHolders) {
      report.warnings.push(
        `${lease.resource} is held by ${lease.holder}, which has written nothing since ` +
          `${lease.last_seen}.`,
      );
    }

    if (sync.damaged > 0) {
      report.warnings.push(
        `${sync.damaged} line(s) in log segments could not be read as entries and were skipped.`,
      );
    }
    const unknownParents = counters["flag:unknown-parent"] ?? 0;
    if (unknownParents > 0) {
      report.warnings.push(
        `${unknownParents} entr${unknownParents === 1 ? "y refers" : "ies refer"} to a parent ` +
          "this machine has not seen. Expected briefly after a partial sync.",
      );
    }
    if ((counters.conflictsOpen ?? 0) > 0) {
      report.warnings.push(
        `${counters.conflictsOpen} open conflict(s): writes made without seeing the current head.`,
      );
    }

    if (options.stateJson !== undefined) {
      const sourcePath = resolve(options.stateJson);
      try {
        await readFile(sourcePath);
      } catch (error) {
        throw new RuntimeError(
          `Cannot read ${sourcePath}: ${formatError(error)}`,
          "import-source-unreadable",
          "RuntimeError",
          { cause: error },
        );
      }
      report.verification = await verifyStateJson(
        engine,
        await new JsonStateStore(sourcePath).load(),
      );
      if (!report.verification.ok) {
        report.warnings.push(`The event log does not match ${sourcePath}.`);
      }
    }

    return report;
  } finally {
    await runtime.close();
  }
}

function isImportRecord(body: EntryBody): body is EntryBody & ImportRecord {
  const counts = body.counts;
  return typeof body.host === "string" && typeof body.sourcePath === "string" &&
    typeof body.sourceDigest === "string" && typeof counts === "object" && counts !== null &&
    ["projects", "changeSets", "events", "validations"].every((key) =>
      Number.isSafeInteger((counts as Record<string, unknown>)[key]));
}

/**
 * Signs that text passed as a shell argument did not arrive as intended: an
 * escape that was never interpreted, a variable that was never expanded, or
 * a quote left open.
 */
export function looksShellDamaged(text: string): boolean {
  const count = (pattern: RegExp) => (text.match(pattern) ?? []).length;

  return (
    /\\[nt]/.test(text) ||
    /\$\{?[A-Za-z_][A-Za-z0-9_]*\}?/.test(text) ||
    count(/"/g) % 2 === 1 ||
    count(/`/g) % 2 === 1
  );
}

export function formatDoctorReport(report: DoctorReport): string {
  const lines = [`State: ${report.state.type} at ${report.state.path}`];
  const counters = report.counters;

  if (counters !== undefined) {
    lines.push(`  writer: ${report.writer ?? "unknown"}`);
    lines.push(
      `  entries: ${counters.entries ?? 0}  writers: ${counters.writers ?? 0}  ` +
        `index rebuilds: ${counters.refolds ?? 0}`,
    );
    const flags = Object.entries(counters)
      .filter(([name]) => name.startsWith("flag:"))
      .map(([name, count]) => `${name.slice("flag:".length)} ${count}`);
    lines.push(
      `  flagged entries: ${counters.flagged ?? 0}` +
        (flags.length > 0 ? ` (${flags.join(", ")})` : ""),
    );
    lines.push(`  open conflicts: ${counters.conflictsOpen ?? 0}`);
    lines.push(`  shell-damaged text: ${report.shellDamaged ?? 0}`);
  }
  if (report.unrecognizedKinds !== undefined && report.unrecognizedKinds.length > 0) {
    lines.push(
      "  unrecognized kinds: " +
        report.unrecognizedKinds.map((item) => `${item.kind} (${item.count})`).join(", "),
    );
  }
  for (const record of report.imports ?? []) {
    lines.push(
      `  imported from ${record.host} on ${record.importedAt}: ` +
        `${record.counts.changeSets} change sets, ${record.counts.events} events, ` +
        `${record.counts.validations} validations (${record.sourcePath})`,
    );
  }
  const check = report.verification;
  if (check !== undefined) {
    lines.push(
      `  state.json check: ${check.ok ? "ok" : "MISMATCH"} ` +
        `(change sets ${check.changeSets.found}/${check.changeSets.source}, ` +
        `events ${check.events.found}/${check.events.source}, ` +
        `validations ${check.validations.found}/${check.validations.source})`,
    );
    for (const mismatch of check.mismatches) {
      lines.push(`    ${mismatch.changeSetId}: ${mismatch.fields.join(", ")}`);
    }
  }
  for (const warning of report.warnings) {
    lines.push(`warning: ${warning}`);
  }

  return lines.join("\n");
}

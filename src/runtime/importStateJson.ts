import { readFile } from "node:fs/promises";
import { resolve } from "node:path";

import type { AgentRuntimeConfig } from "../config/configSchema.js";
import {
  IMPORT_CLIENT,
  IMPORT_SESSION,
  type ImportReport,
  importStateJson,
} from "../consumers/ledger/importStateJson.js";
import { LedgerNotes } from "../consumers/ledger/ledgerNotes.js";
import { formatWriterId, resolveWriterIdentity } from "../engine/writer.js";
import type { AgentRuntimeState } from "../state/stateTypes.js";
import { ConfigError, RuntimeError, StateStoreError, formatError } from "../util/errors.js";
import { VaultRegistry } from "../vaults/vaultRegistry.js";
import { createEngine } from "./createRuntime.js";

export type ImportResult = {
  /** The writer the entries were written as. */
  writer: string;
  sourcePath: string;
  report: ImportReport;
  notes: {
    written: number;
    /** Notes that could not be written, for example because a vault is missing here. */
    failed: Array<{ id: string; reason: string }>;
  };
};

/**
 * Import a `state.json` file into the event log this config points at, then
 * render the notes for what was imported.
 *
 * Run it on each machine with that machine's own file. `host` names the
 * machine the file came from when it is being imported somewhere else.
 */
export async function importStateJsonFile(
  config: AgentRuntimeConfig,
  path: string,
  options: { host?: string } = {},
): Promise<ImportResult> {
  if (config.state.type !== "log") {
    throw new ConfigError(
      'Importing needs the event log. Set state.type to "log" and state.path to a directory, ' +
        "then run the import again.",
      "import-needs-log",
    );
  }

  const sourcePath = resolve(path);
  const { state, sourceText } = await readImportSource(sourcePath);

  const identity = {
    client: IMPORT_CLIENT,
    session: IMPORT_SESSION,
    host: resolveWriterIdentity({ host: options.host }).host,
  };
  // Where the import happens to run says nothing about the imported events.
  const engine = createEngine(config.state.path, identity, { captureCause: async () => ({}) });

  try {
    const report = await importStateJson(engine, state, {
      sourcePath,
      sourceText,
      host: identity.host,
    });

    // Rendered once at the end. Rendering on every entry would rewrite a
    // change set's note once per event.
    const notes = new LedgerNotes(engine, new VaultRegistry(config.vaults));
    const result: ImportResult["notes"] = { written: 0, failed: [] };
    const render = async (id: string, write: () => Promise<unknown>) => {
      try {
        if ((await write()) !== null) {
          result.written += 1;
        }
      } catch (error) {
        result.failed.push({ id, reason: formatError(error) });
      }
    };
    for (const projectId of Object.keys(state.projects)) {
      await render(projectId, () => notes.renderProject(projectId));
    }
    for (const changeSetId of report.changeSetIds) {
      await render(changeSetId, () => notes.renderChangeSet(changeSetId));
    }

    return { writer: formatWriterId(identity), sourcePath, report, notes: result };
  } finally {
    await engine.close();
  }
}

export async function readImportSource(sourcePath: string): Promise<{
  sourceText: string;
  state: AgentRuntimeState;
}> {
  let sourceText: string;
  try {
    sourceText = await readFile(sourcePath, "utf8");
  } catch (error) {
    throw new RuntimeError(
      `Cannot read ${sourcePath}: ${formatError(error)}`,
      "import-source-unreadable",
      "RuntimeError",
      { cause: error },
    );
  }
  return { sourceText, state: parseImportSource(sourceText, sourcePath) };
}

/** Decode the version-1 export from the exact bytes used for the completion record. */
function parseImportSource(text: string, path: string): AgentRuntimeState {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new StateStoreError(
      `State store at ${path} contains invalid JSON: ${formatError(error)}`,
      "state-invalid-json", { cause: error },
    );
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new StateStoreError(`State store at ${path} must contain an object.`);
  }
  const state = value as Partial<AgentRuntimeState>;
  if (state.version !== 1) {
    throw new StateStoreError(`Unsupported state version in ${path}: ${String(state.version)}`);
  }
  for (const key of ["projects", "changeSets", "memoryUpdates"] as const) {
    const records = state[key];
    if (typeof records !== "object" || records === null || Array.isArray(records)) {
      throw new StateStoreError(`State store at ${path} has invalid ${key}.`);
    }
  }
  return state as AgentRuntimeState;
}

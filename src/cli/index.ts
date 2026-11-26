#!/usr/bin/env node

import { createRequire } from "node:module";

import { Command } from "commander";

import { addVaultSubcommand } from "./commands/vault.js";
import { addDoctorSubcommand } from "./commands/doctor.js";
import { addSetupSubcommand } from "./commands/setup.js";
import { addConfigSubcommand } from "./commands/config.js";
import { addProjectSubcommand } from "./commands/project.js";
import { addChangeSetSubcommand } from "./commands/changeSet.js";
import { addImportSubcommand } from "./commands/import.js";
import { addIndexSubcommand } from "./commands/indexCommand.js";
import { addLeaseSubcommands } from "./commands/lease.js";
import { addLogSubcommand } from "./commands/log.js";
import { addMcpSubcommand } from "./commands/mcp.js";
import { addSyncSubcommands } from "./commands/sync.js";
import { formatError, RuntimeError } from "../util/errors.js";

// Resolves from both src/cli (tsx) and dist/cli (built output).
const { version } = createRequire(import.meta.url)("../../package.json") as {
  version: string;
};

function handleCliError(error: unknown): void {
  process.exitCode = 1;

  if (error instanceof RuntimeError) {
    console.error(`${error.name}: ${error.message}`)
    return
  }

  console.error(formatError(error));

  if (error instanceof Error && error.stack) {
    console.error(error.stack);
  }
}

async function runCli(): Promise<void> {
  const program = new Command();

  program
    .name("engzero")
    .description("Persistent AI engineering agent runtime")
    .version(version);

  addVaultSubcommand(program);
  addDoctorSubcommand(program);
  addSetupSubcommand(program);
  addConfigSubcommand(program);
  addProjectSubcommand(program);
  addChangeSetSubcommand(program);
  addImportSubcommand(program);
  addLogSubcommand(program);
  addIndexSubcommand(program);
  addLeaseSubcommands(program);
  addSyncSubcommands(program);
  addMcpSubcommand(program);

  await program.parseAsync(process.argv);
}

runCli()
  .catch(handleCliError)

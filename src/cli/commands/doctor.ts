import { type Command } from "commander";

import type { AgentRuntimeConfig } from "../../config/configSchema.js";
import { loadConfig } from "../../config/loadConfig.js";
import { formatDoctorReport, runDoctor } from "../../runtime/doctor.js";
import { ConfigError } from "../../util/errors.js";

export function addDoctorSubcommand(program: Command) {
  program
    .command("doctor")
    .description("Diagnose possible environment issues")
    .option(
      "--state-json <path>",
      "Check the event log against the state.json it was imported from",
    )
    .option("--json", "Print the report as JSON")
    .action(async (options: { stateJson?: string; json?: boolean }) => {
      let config: AgentRuntimeConfig;
      try {
        config = await loadConfig();
      } catch (error) {
        if (error instanceof ConfigError && error.code === "file-does-not-exist") {
          console.error('Config file not found. Run "engzero setup" to create one.');

          return;
        }
        throw error;
      }

      const report = await runDoctor(config, { stateJson: options.stateJson });
      console.log(options.json ? JSON.stringify(report, null, 2) : formatDoctorReport(report));
      if (report.verification !== undefined && !report.verification.ok) {
        process.exitCode = 1;
      }
    });
}

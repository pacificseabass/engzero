import { type Command } from "commander";

import { withRuntime } from "../runtime.js";
import { requireEngine } from "./log.js";

export function addIndexSubcommand(program: Command): void {
  const index = program
    .command("index")
    .description("Manage the SQLite index derived from the event log");

  index
    .command("rebuild")
    .description("Throw the index away and fold the whole log again")
    .option("--json", "Print the resulting counters as JSON")
    .action(async (options: { json?: boolean }) => {
      const counters = await withRuntime(async (runtime) => {
        const engine = requireEngine(runtime);
        await engine.rebuild();

        return engine.counters();
      });

      console.log(
        options.json
          ? JSON.stringify(counters, null, 2)
          : `Rebuilt index: ${counters.entries ?? 0} entries from ${counters.writers ?? 0} writers`,
      );
    });
}

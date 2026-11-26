import { type Command } from "commander";

import { loadConfig } from "../../config/loadConfig.js";
import { createRuntime } from "../../runtime/createRuntime.js";
import { wrapRuntime } from "../../sdk/index.js";

export function addMcpSubcommand(program: Command): void {
  const mcp = program.command("mcp").description("Model Context Protocol server");

  mcp
    .command("serve")
    .description("Serve engzero's tools over stdio")
    .action(async () => {
      // Loaded before anything is served, so a missing or broken config
      // fails here with a readable message instead of on the first tool call.
      const config = await loadConfig();
      // Loaded here, not at the top of the file: every other command would
      // otherwise pay to load the MCP SDK it never uses.
      const [{ serveStdio }, { createMcpServer }] = await Promise.all([
        import("@modelcontextprotocol/server/stdio"),
        import("../../mcp/server.js"),
      ]);
      const ez = wrapRuntime(createRuntime(config));
      const handle = serveStdio(() => createMcpServer(ez, config), {
        onerror: (error) => console.error(`engzero mcp: ${error.message}`),
      });
      // A session can run for hours. Keep it in step with what other
      // machines write, so its notes and its view of leases stay current.
      const stopWatching =
        config.state.type === "log"
          ? ez.watch({ onError: (error) => console.error(`engzero mcp: sync failed: ${String(error)}`) })
          : async () => undefined;

      let closing = false;
      const shutdown = async () => {
        if (closing) {
          return;
        }
        closing = true;
        await stopWatching().catch(() => undefined);
        await handle.close().catch(() => undefined);
        // Closes the writer's segment, which is what lets other machines
        // read this session's last entries.
        await ez.close().catch(() => undefined);
        process.exit(0);
      };
      process.stdin.once("end", () => void shutdown());
      process.stdin.once("close", () => void shutdown());
      process.once("SIGINT", () => void shutdown());
      process.once("SIGTERM", () => void shutdown());
    });
}

import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";

import { checkVaults } from "../../vaults/vaultChecker.js";
import { toolResult } from "../errors.js";
import { READ_ONLY, type ToolContext } from "../server.js";

export function registerVaultTools(server: McpServer, { config, handle }: ToolContext): void {
  server.registerTool(
    "vault_list",
    {
      title: "List vaults",
      description: "List the configured vaults and what may be done in each.",
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    handle(async () =>
      toolResult(
        config.vaults
          .map((vault) => `${vault.id}\t${vault.capabilities.join(",")}\t${vault.rootPath}`)
          .join("\n") || "No vaults configured.",
        { vaults: config.vaults },
      ),
    ),
  );

  server.registerTool(
    "vault_check",
    {
      title: "Check vault access",
      description:
        "Check that each configured vault exists and can be used. Writes and removes a probe " +
        "file in vaults that allow writing.",
      inputSchema: z.object({}),
      // Not read-only: the check writes a probe file.
      annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    },
    handle(async () => {
      const results = await checkVaults(config.vaults);

      return toolResult(
        results.map((result) => `${result.vaultId}: ${result.status}`).join("\n") ||
          "No vaults configured.",
        { results },
      );
    }),
  );

  server.registerTool(
    "config_show",
    {
      title: "Show configuration",
      description: "Show the configuration this server is running with.",
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    handle(async () =>
      toolResult(`State: ${config.state.type} at ${config.state.path}`, { config }),
    ),
  );
}

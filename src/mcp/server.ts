import { createRequire } from "node:module";

import { type CallToolResult, McpServer, type ToolAnnotations } from "@modelcontextprotocol/server";
import * as z from "zod";

import type { AgentRuntimeConfig } from "../config/configSchema.js";
import type { Cause } from "../engine/entry.js";
import type { Engzero } from "../sdk/index.js";
import { toolError } from "./errors.js";
import { registerChangeSetTools } from "./tools/changeSets.js";
import { registerLeaseTools } from "./tools/leases.js";
import { registerLogTools } from "./tools/log.js";
import { registerProjectTools } from "./tools/projects.js";
import { registerVaultTools } from "./tools/vaults.js";

const { version } = createRequire(import.meta.url)("../../package.json") as { version: string };

export const READ_ONLY: ToolAnnotations = { readOnlyHint: true, openWorldHint: false };
export const WRITES: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  openWorldHint: false,
};

/** Options any write tool accepts beside its own arguments. */
export const writeOptionsShape = {
  idemKey: z
    .string()
    .min(1)
    .optional()
    .describe(
      "Stable key for this write, for example the tool call id. Sending the same key again " +
        "from the same session does nothing, which makes retries safe.",
    ),
  actionTs: z
    .string()
    .optional()
    .describe("ISO time the recorded thing happened, when that is not now."),
  private: z
    .boolean()
    .optional()
    .describe("Keep this entry out of anything that leaves the machine."),
};

export type WriteArgs = {
  idemKey?: string;
  actionTs?: string;
  private?: boolean;
};

/** Write options for a tool call, recording that the write came over MCP. */
export function mcpWriteOptions(args: WriteArgs): {
  idemKey?: string;
  private?: boolean;
  cause: Cause;
} {
  return {
    cause: { via: "mcp", ...(args.actionTs === undefined ? {} : { actionTs: args.actionTs }) },
    ...(args.idemKey === undefined ? {} : { idemKey: args.idemKey }),
    ...(args.private === undefined ? {} : { private: args.private }),
  };
}

export type ToolContext = {
  ez: Engzero;
  config: AgentRuntimeConfig;
  /**
   * Wrap a handler so that a thrown error becomes a tool result, and so the
   * call sees what other processes and machines have written.
   */
  handle<Args>(run: (args: Args) => Promise<CallToolResult>): (args: Args) => Promise<CallToolResult>;
};

/**
 * Build the MCP server over one engzero handle.
 *
 * The handle lives as long as the server does. It owns the session's writer
 * id, and everything a session writes must come from one writer for retries
 * to be recognized, so the services are not rebuilt per call.
 *
 * Nothing here may write to stdout: the stdio transport owns it.
 */
export function createMcpServer(ez: Engzero, config: AgentRuntimeConfig): McpServer {
  const server = new McpServer(
    { name: "engzero", version },
    {
      instructions:
        "engzero keeps a ledger of change sets. Journal what you do as you do it: create a " +
        "change set, set its status, append events, record validations, and close it with a " +
        "summary. Writes are never refused; anything unusual is recorded and returned as flags. " +
        "Before working on a branch or change set that others may touch, check lease_who and " +
        "claim it with lease_claim.",
    },
  );

  const context: ToolContext = {
    ez,
    config,
    handle: (run) => async (args) => {
      try {
        if (config.state.type === "log") {
          await ez.sync().catch(() => undefined);
        }

        return await run(args);
      } catch (error) {
        return toolError(error);
      }
    },
  };

  registerProjectTools(server, context);
  registerChangeSetTools(server, context);
  registerVaultTools(server, context);
  registerLogTools(server, context);
  if (config.state.type === "log") {
    registerLeaseTools(server, context);
  }

  return server;
}

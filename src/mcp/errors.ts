import type { CallToolResult } from "@modelcontextprotocol/server";

import { RuntimeError } from "../util/errors.js";

/** A successful tool result: a one-line summary beside the structured value. */
export function toolResult(text: string, structured: Record<string, unknown>): CallToolResult {
  return {
    content: [{ type: "text", text }],
    structuredContent: structured,
  };
}

/**
 * Turn a thrown error into a tool result the model can read and act on.
 * Domain errors keep their name and code. Anything else is reported in
 * general terms, with the detail going to stderr, which is the only place a
 * stdio server may write diagnostics.
 */
export function toolError(error: unknown): CallToolResult {
  if (error instanceof RuntimeError) {
    return {
      isError: true,
      content: [{ type: "text", text: `${error.name} (${error.code}): ${error.message}` }],
      structuredContent: { error: { name: error.name, code: error.code, message: error.message } },
    };
  }

  console.error(error instanceof Error ? (error.stack ?? error.message) : String(error));

  return {
    isError: true,
    content: [{ type: "text", text: "Internal error. See the server's stderr for details." }],
    structuredContent: { error: { name: "InternalError", code: "internal-error" } },
  };
}

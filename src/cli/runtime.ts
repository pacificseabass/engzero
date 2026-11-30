import type { Command } from "commander";

import type { Cause } from "../engine/entry.js";
import { type Engzero, openEngzero } from "../sdk/index.js";
import { RuntimeError } from "../util/errors.js";

/**
 * Run one command through the SDK and close the handle afterwards. Closing
 * is what turns this process's open log segment into a closed one that other
 * machines can read, so it happens even when the command fails.
 */
export async function withEngzero<T>(run: (ez: Engzero) => Promise<T>): Promise<T> {
  const ez = await openEngzero();
  try {
    return await run(ez);
  } finally {
    await ez.close();
  }
}

/** Fields any write may carry when it comes in as JSON. */
export type StdinWriteFields = {
  idemKey?: unknown;
  cause?: unknown;
  private?: unknown;
};

export type CliWriteOptions = {
  idemKey?: string;
  cause: Cause;
  private?: boolean;
};

/**
 * Read one JSON object from stdin. This is the documented way to pass text
 * to a mutating command: nothing a shell does to quotes, newlines or `$`
 * can reach a value that never goes through a shell.
 */
export async function readJsonStdin(
  input: NodeJS.ReadableStream = process.stdin,
): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of input) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Buffer));
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (text.length === 0) {
    throw new RuntimeError("--json-stdin was given but stdin was empty.", "invalid-json-stdin");
  }

  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new RuntimeError(
      `--json-stdin could not be parsed as JSON: ${(error as Error).message}`,
      "invalid-json-stdin",
    );
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new RuntimeError("--json-stdin must be a JSON object.", "invalid-json-stdin");
  }

  return value as Record<string, unknown>;
}

/** The JSON object from stdin when `--json-stdin` was given, otherwise empty. */
export async function stdinFields(options: { jsonStdin?: boolean }): Promise<Record<string, unknown>> {
  return options.jsonStdin === true ? readJsonStdin() : {};
}

/**
 * Write options for a CLI call. Records which path the write took, so that
 * `doctor` can tell text that went through a shell from text that did not.
 */
export function cliWriteOptions(
  fields: StdinWriteFields,
  options: { jsonStdin?: boolean },
): CliWriteOptions {
  if (fields.private !== undefined && typeof fields.private !== "boolean") {
    throw new RuntimeError('"private" must be a boolean.', "invalid-json-stdin");
  }
  if (fields.idemKey !== undefined && (typeof fields.idemKey !== "string" || !fields.idemKey)) {
    throw new RuntimeError('"idemKey" must be a non-empty string.', "invalid-json-stdin");
  }
  if (fields.cause !== undefined &&
      (typeof fields.cause !== "object" || fields.cause === null || Array.isArray(fields.cause))) {
    throw new RuntimeError('"cause" must be an object.', "invalid-json-stdin");
  }
  const given =
    typeof fields.cause === "object" && fields.cause !== null ? (fields.cause as Cause) : {};

  return {
    cause: { ...given, via: options.jsonStdin === true ? "cli-stdin" : "cli" },
    ...(typeof fields.idemKey === "string" ? { idemKey: fields.idemKey } : {}),
    ...(typeof fields.private === "boolean" ? { private: fields.private } : {}),
  };
}

/** A string from the JSON object, or from the flag when the object lacks it. */
export function pickString(
  fields: Record<string, unknown>,
  name: string,
  flag: string | undefined,
): string | undefined {
  const value = fields[name];
  if (value === undefined || value === null) {
    return flag;
  }
  if (typeof value !== "string") {
    throw new RuntimeError(`"${name}" in --json-stdin must be a string.`, "invalid-json-stdin");
  }

  return value;
}

/**
 * Fail the way commander does for a missing required option. Options that
 * may instead arrive on stdin cannot be declared required to commander.
 */
export function requireValue(
  command: Command,
  value: string | undefined,
  flags: string,
): string {
  if (value === undefined || value.length === 0) {
    command.error(`error: required option '${flags}' not specified`);
  }

  return value as string;
}

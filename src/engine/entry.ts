import { createHash } from "node:crypto";

import { InvalidEntryError } from "../util/errors.js";

/** `<client>:<session>@<host>`, for example `claude:s_8f2a@tlaloc`. */
export type WriterId = string;

/**
 * How long an entry outlives compaction.
 *
 * - `durable` entries are kept in every snapshot, so their history survives
 *   pruning.
 * - `session` entries are dropped once they are older than the retention
 *   window and a snapshot covers them.
 * - `ephemeral` entries are dropped as soon as a snapshot covers them.
 */
export type Tier = "ephemeral" | "session" | "durable";

/** Where and why an entry was written. Captured automatically where possible. */
export type Cause = {
  /** When the recorded thing happened, if different from the write time. */
  actionTs?: string;
  cwd?: string;
  branch?: string;
  sha?: string;
  worktree?: string;
  pr?: string;
  ticket?: string;
  toolCall?: string;
  promptRef?: string;
  model?: string;
  compactionEpoch?: number;
  /** The write path: `cli` for shell arguments, `cli-stdin`, `mcp`, or `sdk`. */
  via?: string;
};

export type EntryBody = Record<string, unknown> & { text?: string };

export type Entry = {
  /** `sha256(writer, idemKey)`, truncated. A retry with the same key is a no-op. */
  id: string;
  writer: WriterId;
  /** Monotonic per writer, starting at 1. */
  seq: number;
  /** Lamport clock assigned at write time. Never rewritten in the log. */
  clock: number;
  /** Entry ids this entry depends on. Includes `base` when it is set. */
  parents: string[];
  /** ISO write time. Advisory only. */
  ts: string;
  /** Open string. Rules know some kinds and flag the rest. */
  kind: string;
  /** Path-like key. The first segment selects the rule set. */
  target: string;
  /** Head of `target` the writer observed, or null for a new target. */
  base: string | null;
  tier: Tier;
  /** Excluded from any projection that leaves the machine. */
  private: boolean;
  idemKey: string;
  cause: Cause;
  body: EntryBody;
};

const ENTRY_ID_LENGTH = 20;

/**
 * The id depends only on the writer and the idempotency key, so a writer that
 * retries a write after a crash derives the same id and the log can skip it.
 */
export function deriveEntryId(writer: WriterId, idemKey: string): string {
  return createHash("sha256")
    .update(writer)
    .update("\0")
    .update(idemKey)
    .digest("hex")
    .slice(0, ENTRY_ID_LENGTH);
}

/** The machine a writer runs on: everything after the last `@`. */
export function hostOf(writer: WriterId): string {
  const at = writer.lastIndexOf("@");

  return at === -1 ? "" : writer.slice(at + 1);
}

/** The first path segment of a target, which selects its rule set. */
export function prefixOf(target: string): string {
  const slash = target.indexOf("/");

  return slash === -1 ? target : target.slice(0, slash);
}

const TIERS: readonly Tier[] = ["ephemeral", "session", "durable"];

/**
 * Check a value read from a segment and return it as an entry.
 *
 * This guards the read path against damaged or foreign lines. It is not a
 * gate on what may be written: kinds and targets are open strings.
 */
export function parseEntry(value: unknown): Entry {
  if (!isRecord(value)) {
    throw new InvalidEntryError("Entry must be an object.");
  }

  const entry = value as Partial<Entry>;
  const text = (field: keyof Entry): string => {
    const found = entry[field];
    if (typeof found !== "string" || found.length === 0) {
      throw new InvalidEntryError(`Entry field "${field}" must be a non-empty string.`);
    }

    return found;
  };
  const count = (field: "seq" | "clock"): number => {
    const found = entry[field];
    if (typeof found !== "number" || !Number.isSafeInteger(found) || found < 1) {
      throw new InvalidEntryError(`Entry field "${field}" must be a positive integer.`);
    }

    return found;
  };

  const writer = text("writer");
  const idemKey = text("idemKey");
  const id = text("id");
  if (id !== deriveEntryId(writer, idemKey)) {
    throw new InvalidEntryError(`Entry id ${id} does not match its writer and idempotency key.`);
  }

  const { parents, base, tier, cause, body } = entry;
  if (!Array.isArray(parents) || parents.some((parent) => typeof parent !== "string")) {
    throw new InvalidEntryError('Entry field "parents" must be a list of entry ids.');
  }
  if (base !== null && typeof base !== "string") {
    throw new InvalidEntryError('Entry field "base" must be an entry id or null.');
  }
  if (tier === undefined || !TIERS.includes(tier)) {
    throw new InvalidEntryError(`Entry field "tier" must be one of: ${TIERS.join(", ")}.`);
  }
  if (typeof entry.private !== "boolean") {
    throw new InvalidEntryError('Entry field "private" must be a boolean.');
  }
  if (!isRecord(cause)) {
    throw new InvalidEntryError('Entry field "cause" must be an object.');
  }
  for (const field of [
    "actionTs", "cwd", "branch", "sha", "worktree", "pr", "ticket",
    "toolCall", "promptRef", "model", "via",
  ] as const) {
    if (cause[field] !== undefined && typeof cause[field] !== "string") {
      throw new InvalidEntryError(`Entry cause field "${field}" must be a string.`);
    }
  }
  if (!isRecord(body)) {
    throw new InvalidEntryError('Entry field "body" must be an object.');
  }

  return {
    id,
    writer,
    seq: count("seq"),
    clock: count("clock"),
    parents,
    ts: text("ts"),
    kind: text("kind"),
    target: text("target"),
    base,
    tier,
    private: entry.private,
    idemKey,
    cause,
    body,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

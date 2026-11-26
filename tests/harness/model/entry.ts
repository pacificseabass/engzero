import { createHash } from "node:crypto";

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

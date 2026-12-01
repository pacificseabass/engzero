import { execFile } from "node:child_process";
import { hostname, userInfo } from "node:os";

import { randomId } from "../util/ids.js";
import type { Cause, WriterId } from "./entry.js";

/** Who is writing: which program, which session of it, on which machine. */
export type WriterIdentity = {
  client: string;
  session: string;
  host: string;
};

export type ResolveWriterOptions = {
  client?: string;
  session?: string;
  host?: string;
  env?: NodeJS.ProcessEnv;
};

const CAUSE_TIMEOUT_MS = 200;
/**
 * How long one read of git is reused. Long enough that a burst of writes asks
 * git once, short enough that a write made after a checkout or a commit is
 * very unlikely to carry the one before it.
 */
const CAUSE_MAX_AGE_MS = 1000;
const WRITER_ID = /^[A-Za-z0-9._-]+(?::[A-Za-z0-9._-]+)+@[A-Za-z0-9._-]+$/;
const SAFE_COMPONENT = /[^A-Za-z0-9._-]+/g;

/**
 * Work out the writer for this process.
 *
 * A writer is a session, not a process: every process of one agent session
 * writes as the same writer, and the log serializes them with a lock on that
 * writer's directory. The session comes from `ENGZERO_SESSION`, then from the
 * harness (Claude Code sets `CLAUDE_CODE_SESSION_ID`). A person at a terminal
 * has no session, so the plain CLI writes as the OS user.
 */
export function resolveWriterIdentity(options: ResolveWriterOptions = {}): WriterIdentity {
  const env = options.env ?? process.env;
  const harnessSession = nonEmpty(env.CLAUDE_CODE_SESSION_ID);
  const client =
    nonEmpty(options.client) ??
    nonEmpty(env.ENGZERO_CLIENT) ??
    (harnessSession !== undefined || nonEmpty(env.CLAUDECODE) !== undefined
      ? "claude"
      : "cli");
  const session =
    nonEmpty(options.session) ??
    nonEmpty(env.ENGZERO_SESSION) ??
    harnessSession ??
    (client === "cli" ? currentUser() : `s_${randomId()}`);
  const host = nonEmpty(options.host) ?? nonEmpty(env.ENGZERO_HOST) ?? hostname();

  return {
    client: sanitizeClient(client),
    session: sanitize(session, "session"),
    host: sanitize(host, "host"),
  };
}

/** The writer the engine itself uses on a machine, for rebase records and the like. */
export function systemWriter(host: string): WriterIdentity {
  return { client: "engzero", session: "sys", host: sanitize(host, "host") };
}

export function formatWriterId(identity: WriterIdentity): WriterId {
  return `${identity.client}:${identity.session}@${identity.host}`;
}

/** Split a writer id. The client may itself contain colons, as in `daemon:sync`. */
export function parseWriterId(writer: WriterId): WriterIdentity | null {
  const at = writer.lastIndexOf("@");
  const colon = writer.lastIndexOf(":", at);
  if (at === -1 || colon === -1) {
    return null;
  }

  const identity = {
    client: writer.slice(0, colon),
    session: writer.slice(colon + 1, at),
    host: writer.slice(at + 1),
  };

  return identity.client && identity.session && identity.host ? identity : null;
}

/**
 * Directory name for a writer's segments. Colons are not valid in file names
 * on every platform the log may be synced to, so they are written as `~`,
 * which no identity component can contain.
 */
export function writerDirName(writer: WriterId): string {
  if (!WRITER_ID.test(writer)) {
    throw new Error("Invalid writer id for segment directory.");
  }
  return writer.replaceAll(":", "~");
}

export function writerFromDirName(name: string): WriterId | null {
  const writer = name.replaceAll("~", ":");

  return !name.includes(":") && WRITER_ID.test(writer) ? writer : null;
}

type CachedCause = { cause: Promise<Cause>; readAt: number };

const causeCache = new Map<string, CachedCause>();

/**
 * Where this process is working: cwd, and branch, commit and worktree when it
 * is inside a git repository. Git gets a short budget so a slow or missing
 * repository never holds up a write.
 *
 * One read is reused for `maxAgeMs` per directory and then taken again. A
 * process that outlives a checkout or a commit, such as the MCP server or the
 * sync watcher, would otherwise stamp every later entry with the branch and
 * commit it started on. Age is measured on the monotonic clock, so a step of
 * the wall clock cannot keep an old read alive.
 */
export function captureCause(
  options: { cwd?: string; timeoutMs?: number; maxAgeMs?: number } = {},
): Promise<Cause> {
  const cwd = options.cwd ?? process.cwd();
  const maxAgeMs = options.maxAgeMs ?? CAUSE_MAX_AGE_MS;
  const now = performance.now();
  let cached = causeCache.get(cwd);
  if (cached === undefined || now - cached.readAt >= maxAgeMs) {
    cached = {
      cause: readGitCause(cwd, options.timeoutMs ?? CAUSE_TIMEOUT_MS),
      readAt: now,
    };
    causeCache.set(cwd, cached);
  }

  return cached.cause.then((found) => ({ ...found }));
}

function readGitCause(cwd: string, timeoutMs: number): Promise<Cause> {
  return new Promise((resolve) => {
    execFile(
      "git",
      // Prints the worktree root, the commit, then the branch name.
      ["rev-parse", "--show-toplevel", "HEAD", "--abbrev-ref", "HEAD"],
      { cwd, timeout: timeoutMs, windowsHide: true },
      (error, stdout) => {
        if (error) {
          resolve({ cwd });
          return;
        }
        const [worktree, sha, branch] = stdout.split("\n").map((line) => line.trim());
        const cause: Cause = { cwd };
        if (worktree) {
          cause.worktree = worktree;
        }
        if (sha) {
          cause.sha = sha;
        }
        // A detached HEAD reports the literal "HEAD", which is not a branch.
        if (branch && branch !== "HEAD") {
          cause.branch = branch;
        }
        resolve(cause);
      },
    );
  });
}

function sanitizeClient(client: string): string {
  return client
    .split(":")
    .map((part) => sanitize(part, "client"))
    .join(":");
}

function sanitize(value: string, fallback: string): string {
  const cleaned = value.trim().replace(SAFE_COMPONENT, "-").replace(/^-+|-+$/g, "");

  return cleaned.length > 0 ? cleaned : fallback;
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();

  return trimmed ? trimmed : undefined;
}

function currentUser(): string {
  try {
    return userInfo().username;
  } catch {
    return "user";
  }
}

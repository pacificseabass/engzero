import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  captureCause,
  formatWriterId,
  parseWriterId,
  resolveWriterIdentity,
  systemWriter,
  writerDirName,
  writerFromDirName,
} from "../../src/engine/writer.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.map((path) => rm(path, { recursive: true, force: true })));
  tempDirs.length = 0;
});

async function tempDir(): Promise<string> {
  const path = await realpath(await mkdtemp(join(tmpdir(), "engzero-writer-")));
  tempDirs.push(path);

  return path;
}

describe("writer identity", () => {
  it("prefers explicit options, then ENGZERO_* variables", () => {
    const env = {
      ENGZERO_CLIENT: "codex",
      ENGZERO_SESSION: "s_env",
      ENGZERO_HOST: "envhost",
      CLAUDE_CODE_SESSION_ID: "claude-session",
    };

    expect(resolveWriterIdentity({ env })).toEqual({
      client: "codex",
      session: "s_env",
      host: "envhost",
    });
    expect(
      resolveWriterIdentity({ client: "daemon:sync", session: "s1", host: "tlaloc", env }),
    ).toEqual({ client: "daemon:sync", session: "s1", host: "tlaloc" });
  });

  it("uses the Claude Code session so every process of a session is one writer", () => {
    const env = { CLAUDE_CODE_SESSION_ID: "6ac5ae73-0a8d", ENGZERO_HOST: "tlaloc" };

    expect(resolveWriterIdentity({ env })).toEqual({
      client: "claude",
      session: "6ac5ae73-0a8d",
      host: "tlaloc",
    });
    expect(resolveWriterIdentity({ env })).toEqual(resolveWriterIdentity({ env }));
  });

  it("gives the plain CLI a stable writer instead of one per process", () => {
    const env = { ENGZERO_HOST: "tlaloc" };
    const first = resolveWriterIdentity({ env });

    expect(first.client).toBe("cli");
    expect(first.session).not.toMatch(/^s_/);
    expect(resolveWriterIdentity({ env })).toEqual(first);
  });

  it("mints a fresh session for an agent client that reports none", () => {
    const env = { ENGZERO_CLIENT: "codex", ENGZERO_HOST: "tlaloc" };

    expect(resolveWriterIdentity({ env }).session).toMatch(/^s_[a-z0-9]{6}$/);
    expect(resolveWriterIdentity({ env }).session).not.toBe(
      resolveWriterIdentity({ env }).session,
    );
  });

  it("keeps path and separator characters out of every component", () => {
    const identity = resolveWriterIdentity({
      client: "a/b",
      session: "../../etc",
      host: "my host@home~1",
      env: {},
    });

    expect(identity).toEqual({ client: "a-b", session: "..-..-etc", host: "my-host-home-1" });
    expect(formatWriterId(identity)).not.toMatch(/[/~\s]/);
  });

  it("formats and parses writer ids, including clients with colons", () => {
    const identity = { client: "daemon:sync", session: "s1", host: "tlaloc" };
    const writer = formatWriterId(identity);

    expect(writer).toBe("daemon:sync:s1@tlaloc");
    expect(parseWriterId(writer)).toEqual(identity);
    expect(parseWriterId("no-separators")).toBeNull();
    expect(parseWriterId(":s1@host")).toBeNull();
    expect(formatWriterId(systemWriter("tlaloc"))).toBe("engzero:sys@tlaloc");
  });

  it("maps a writer id to a directory name and back", () => {
    const writer = "daemon:sync:s1@tlaloc";

    expect(writerDirName(writer)).toBe("daemon~sync~s1@tlaloc");
    expect(writerFromDirName(writerDirName(writer))).toBe(writer);
    expect(writerFromDirName("__snapshot__")).toBeNull();
    expect(() => writerDirName("client:sub/session@host")).toThrow();
    expect(() => writerDirName("client:sub~session@host")).toThrow();
    expect(writerFromDirName("client:session@host")).toBeNull();
  });
});

describe("captureCause", () => {
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args], {
      cwd,
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString()
      .trim();

  it("records branch, commit and worktree inside a repository", async () => {
    const repo = await tempDir();
    git(repo, "init", "--quiet", "--initial-branch", "feature-x");
    git(repo, "commit", "--quiet", "--allow-empty", "-m", "first");

    expect(await captureCause({ cwd: repo, timeoutMs: 5000 })).toEqual({
      cwd: repo,
      worktree: repo,
      sha: git(repo, "rev-parse", "HEAD"),
      branch: "feature-x",
    });
  });

  it("omits the branch on a detached HEAD", async () => {
    const repo = await tempDir();
    git(repo, "init", "--quiet");
    git(repo, "commit", "--quiet", "--allow-empty", "-m", "first");
    git(repo, "checkout", "--quiet", "--detach");

    const cause = await captureCause({ cwd: repo, timeoutMs: 5000 });

    expect(cause.sha).toBe(git(repo, "rev-parse", "HEAD"));
    expect(cause.branch).toBeUndefined();
  });

  it("falls back to the cwd outside a repository", async () => {
    const dir = await tempDir();

    expect(await captureCause({ cwd: dir, timeoutMs: 5000 })).toEqual({ cwd: dir });
  });

  it("returns a copy so callers cannot change the cached value", async () => {
    const dir = await tempDir();
    const first = await captureCause({ cwd: dir });
    first.branch = "mutated";

    expect((await captureCause({ cwd: dir })).branch).toBeUndefined();
  });

  it("sees a checkout and a commit once an earlier read has aged out", async () => {
    const repo = await tempDir();
    git(repo, "init", "--quiet", "--initial-branch", "feature-x");
    git(repo, "commit", "--quiet", "--allow-empty", "-m", "first");
    const before = await captureCause({ cwd: repo, timeoutMs: 5000 });

    git(repo, "checkout", "--quiet", "-b", "feature-y");
    git(repo, "commit", "--quiet", "--allow-empty", "-m", "second");
    const after = await captureCause({ cwd: repo, timeoutMs: 5000, maxAgeMs: 0 });

    expect(before.branch).toBe("feature-x");
    expect(after.branch).toBe("feature-y");
    expect(after.sha).toBe(git(repo, "rev-parse", "HEAD"));
    expect(after.sha).not.toBe(before.sha);
  });

  it("reuses a recent read, so a burst of writes asks git once", async () => {
    const repo = await tempDir();
    git(repo, "init", "--quiet", "--initial-branch", "feature-x");
    git(repo, "commit", "--quiet", "--allow-empty", "-m", "first");
    const first = await captureCause({ cwd: repo, timeoutMs: 5000 });

    git(repo, "commit", "--quiet", "--allow-empty", "-m", "second");
    const second = await captureCause({ cwd: repo, timeoutMs: 5000, maxAgeMs: 60_000 });

    expect(second.sha).toBe(first.sha);
    expect(second.sha).not.toBe(git(repo, "rev-parse", "HEAD"));
  });
});

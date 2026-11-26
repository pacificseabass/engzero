import { execFile } from "node:child_process";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { afterEach, describe, expect, it } from "vitest";

import type { Entry } from "../../src/engine/entry.js";
import { FsSegmentStore } from "../../src/engine/segments/fsSegmentStore.js";

const execute = promisify(execFile);
const projectRoot = fileURLToPath(new URL("../../", import.meta.url));
const worker = fileURLToPath(new URL("./fixtures/appendWorker.ts", import.meta.url));
const HOST = "alpha";
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.map((path) => rm(path, { recursive: true, force: true })));
  tempDirs.length = 0;
});

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), "engzero-log-concurrency-"));
  tempDirs.push(dir);
  const root = join(dir, "log");
  const lockDir = join(dir, "locks");

  const spawn = async (writer: string, count: number, keyPrefix: string) => {
    const { stdout } = await execute(
      process.execPath,
      ["--import", "tsx", worker, root, lockDir, HOST, writer, String(count), keyPrefix],
      { cwd: projectRoot, maxBuffer: 16 * 1024 * 1024 },
    );

    return JSON.parse(stdout.trim().split("\n").at(-1) as string) as { written: number };
  };

  const readAll = async (): Promise<Entry[]> => {
    const store = new FsSegmentStore({ root, lockDir, host: HOST });
    const entries: Entry[] = [];
    let damaged = 0;
    for (const writer of await store.listWriters()) {
      for (const ref of await store.listSegments(writer)) {
        const read = await store.read(ref);
        entries.push(...read.entries);
        damaged += read.damaged;
      }
    }
    expect(damaged).toBe(0);

    return entries;
  };

  return { root, lockDir, spawn, readAll };
}

function seqsOf(entries: Entry[], writer: string): number[] {
  return entries
    .filter((entry) => entry.writer === writer)
    .map((entry) => entry.seq)
    .sort((a, b) => a - b);
}

function range(length: number): number[] {
  return Array.from({ length }, (_, index) => index + 1);
}

describe("processes appending to one log with no wrapper lock", () => {
  it("loses nothing and repeats nothing across 10,000 entries from two writers", async () => {
    const { spawn, readAll } = await fixture();
    const a = `sim:a@${HOST}`;
    const b = `sim:b@${HOST}`;

    const results = await Promise.all([spawn(a, 5000, "a"), spawn(b, 5000, "b")]);
    const entries = await readAll();

    expect(results).toEqual([{ written: 5000 }, { written: 5000 }]);
    expect(entries).toHaveLength(10_000);
    expect(new Set(entries.map((entry) => entry.id)).size).toBe(10_000);
    expect(seqsOf(entries, a)).toEqual(range(5000));
    expect(seqsOf(entries, b)).toEqual(range(5000));
  }, 60_000);

  it("keeps one contiguous seq when several processes share a writer", async () => {
    const { spawn, readAll, lockDir } = await fixture();
    const shared = `claude:session-1@${HOST}`;

    const results = await Promise.all([
      spawn(shared, 300, "p1"),
      spawn(shared, 300, "p2"),
      spawn(shared, 300, "p3"),
    ]);
    const entries = await readAll();

    expect(results.map((result) => result.written)).toEqual([300, 300, 300]);
    expect(new Set(entries.map((entry) => entry.id)).size).toBe(900);
    expect(seqsOf(entries, shared)).toEqual(range(900));
    expect(await readdir(lockDir)).toEqual([]);
  }, 60_000);

  it("writes nothing twice when a process replays the same writes", async () => {
    const { spawn, readAll } = await fixture();
    const writer = `claude:session-2@${HOST}`;

    const first = await spawn(writer, 5, "replay");
    const second = await spawn(writer, 5, "replay");

    expect(first).toEqual({ written: 5 });
    expect(second).toEqual({ written: 0 });
    expect(seqsOf(await readAll(), writer)).toEqual(range(5));
  }, 60_000);
});

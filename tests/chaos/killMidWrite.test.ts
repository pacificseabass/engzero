import { spawn } from "node:child_process";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import { deriveEntryId, type Entry } from "../../src/engine/entry.js";
import { FsSegmentStore } from "../../src/engine/segments/fsSegmentStore.js";
import { makeEntry } from "../harness/builders.js";

const projectRoot = fileURLToPath(new URL("../../", import.meta.url));
const worker = fileURLToPath(
  new URL("../integration/fixtures/appendWorker.ts", import.meta.url),
);
const HOST = "alpha";
const WRITER = `sim:crash@${HOST}`;
const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.map((path) => rm(path, { recursive: true, force: true })));
  tempDirs.length = 0;
});

/** Start a process that appends forever and kill it once it is under way. */
async function appendUntilKilled(root: string, lockDir: string, runMs: number): Promise<void> {
  // Loaded through `--import tsx` so the worker is this one process. The tsx
  // launcher would run it in a child that a kill of the launcher leaves alive.
  const child = spawn(
    process.execPath,
    ["--import", "tsx", worker, root, lockDir, HOST, WRITER, "0", "crash"],
    { cwd: projectRoot, stdio: ["ignore", "pipe", "inherit"] },
  );
  await new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.stdout.once("data", () => resolve());
  });
  await new Promise((resolve) => setTimeout(resolve, runMs));

  const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
  child.kill("SIGKILL");
  await exited;
}

describe("a writer killed mid-write", () => {
  it.each([40, 90, 150])(
    "leaves a log that reads cleanly and can be appended to (killed after %i ms)",
    async (runMs) => {
      const dir = await mkdtemp(join(tmpdir(), "engzero-chaos-kill-"));
      tempDirs.push(dir);
      const root = join(dir, "log");
      const lockDir = join(dir, "locks");

      await appendUntilKilled(root, lockDir, runMs);

      const store = new FsSegmentStore({ root, lockDir, host: HOST, idleCloseMs: 0 });
      const before: Entry[] = [];
      for (const ref of await store.listSegments(WRITER)) {
        const read = await store.read(ref);
        expect(read.damaged).toBe(0);
        before.push(...read.entries);
      }
      const seqs = before.map((entry) => entry.seq);
      expect(seqs.length).toBeGreaterThan(0);
      expect(seqs).toEqual(Array.from({ length: seqs.length }, (_, index) => index + 1));

      // The dead process may have held the writer lock. The next writer takes
      // it over, drops any half-written line, and carries on from the last seq.
      const next = await store.append(WRITER, deriveEntryId(WRITER, "after-crash"), (seq) =>
        makeEntry({ writer: WRITER, seq, clock: seq, idemKey: "after-crash" }),
      );
      await store.close();

      expect(next.entry.seq).toBe(seqs.length + 1);
      const writerDir = join(root, "sim~crash@alpha");
      for (const name of await readdir(writerDir)) {
        expect(name).toMatch(/^\d{8}\.ndjson$/);
        const contents = await readFile(join(writerDir, name), "utf8");
        expect(contents.endsWith("\n")).toBe(true);
        for (const line of contents.split("\n").filter(Boolean)) {
          expect(() => JSON.parse(line)).not.toThrow();
        }
      }
    },
    30_000,
  );
});

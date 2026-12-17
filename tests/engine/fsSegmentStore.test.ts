import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { deriveEntryId, type Entry } from "../../src/engine/entry.js";
import { Log } from "../../src/engine/log.js";
import {
  FsSegmentStore,
  type FsSegmentStoreOptions,
} from "../../src/engine/segments/fsSegmentStore.js";
import { WriterCollisionError } from "../../src/util/errors.js";
import { makeEntry } from "../harness/builders.js";

const HOST = "alpha";
const A = `sim:a@${HOST}`;
const A_DIR = `sim~a@${HOST}`;
const tempDirs: string[] = [];
const stores: FsSegmentStore[] = [];

afterEach(async () => {
  // Some tests leave a segment open on purpose, to stand in for a process
  // that died. Release those handles before the directory goes away.
  await Promise.all(stores.map((store) => store.close().catch(() => undefined)));
  stores.length = 0;
  await Promise.all(tempDirs.map((path) => rm(path, { recursive: true, force: true })));
  tempDirs.length = 0;
});

async function fixture(options: Partial<FsSegmentStoreOptions> = {}) {
  const dir = await mkdtemp(join(tmpdir(), "engzero-fs-store-"));
  tempDirs.push(dir);
  const root = join(dir, "log");
  const lockDir = join(dir, "locks");
  const create = (overrides: Partial<FsSegmentStoreOptions> = {}) => {
    const store = new FsSegmentStore({
      root,
      lockDir,
      host: HOST,
      idleCloseMs: 0,
      ...options,
      ...overrides,
    });
    stores.push(store);

    return store;
  };

  return { dir, root, lockDir, writerDir: join(root, A_DIR), store: create(), create };
}

function append(store: FsSegmentStore, key: string, writer = A, body: Entry["body"] = {}) {
  return store.append(writer, deriveEntryId(writer, key), (seq) =>
    makeEntry({ writer, seq, clock: seq, idemKey: key, body }),
  );
}

async function readAll(store: FsSegmentStore, writer = A): Promise<Entry[]> {
  const entries: Entry[] = [];
  for (const ref of await store.listSegments(writer)) {
    entries.push(...(await store.read(ref)).entries);
  }

  return entries;
}

describe("FsSegmentStore layout", () => {
  it("writes one NDJSON line per entry into an open segment, then closes it", async () => {
    const { store, writerDir } = await fixture();
    await append(store, "k1");
    await append(store, "k2");

    expect(await readdir(writerDir)).toEqual(["00000001.ndjson.open"]);
    const lines = (await readFile(join(writerDir, "00000001.ndjson.open"), "utf8")).split("\n");
    expect(lines).toHaveLength(3);
    expect(lines[2]).toBe("");
    expect(JSON.parse(lines[0] as string)).toMatchObject({ writer: A, seq: 1 });

    await store.close();
    expect(await readdir(writerDir)).toEqual(["00000001.ndjson"]);
  });

  it("keeps the log private to its owner", async () => {
    const { store, root, writerDir } = await fixture();
    await append(store, "k1");
    await store.close();

    expect((await stat(root)).mode & 0o777).toBe(0o700);
    expect((await stat(writerDir)).mode & 0o777).toBe(0o700);
    expect((await stat(join(writerDir, "00000001.ndjson"))).mode & 0o777).toBe(0o600);
  });

  it("keeps locks outside the synced directory and releases them", async () => {
    const { store, root, lockDir } = await fixture();
    await append(store, "k1");

    expect(await readdir(lockDir)).toEqual([]);
    expect(await readdir(root)).toEqual([A_DIR]);
  });
});

describe("FsSegmentStore rotation", () => {
  it("rotates once the open segment would pass the size limit", async () => {
    const { store, writerDir } = await fixture({ maxSegmentBytes: 700 });
    for (let i = 1; i <= 6; i += 1) {
      await append(store, `k${i}`, A, { text: "x".repeat(100) });
    }
    await store.close();

    const names = await readdir(writerDir);
    expect(names.length).toBeGreaterThan(1);
    expect(names.every((name) => /^\d{8}\.ndjson$/.test(name))).toBe(true);
    // Segment names are the seq of their first entry, and nothing is lost.
    expect((await readAll(store)).map((entry) => entry.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    for (const ref of await store.listSegments(A)) {
      expect((await store.read(ref)).entries[0]?.seq).toBe(ref.seqStart);
    }
  });

  it("accounts for bytes appended by a second process before rotating", async () => {
    const { store, create } = await fixture({ maxSegmentBytes: 1024 * 1024 });
    const other = create();
    await append(store, "first");
    await append(other, "large", A, { text: "x".repeat(700_000) });
    await append(store, "next", A, { text: "y".repeat(400_000) });
    expect((await store.listSegments(A)).map((ref) => ref.seqStart)).toEqual([1, 3]);
  });

  it("writes an entry larger than the limit instead of refusing it", async () => {
    const { store } = await fixture({ maxSegmentBytes: 200 });
    await append(store, "big", A, { text: "x".repeat(5000) });
    await append(store, "after");
    await store.close();

    expect((await readAll(store)).map((entry) => entry.seq)).toEqual([1, 2]);
  });

  it("rotates a segment that has been open too long", async () => {
    const { store, writerDir } = await fixture({ maxSegmentAgeMs: 20 });
    await append(store, "k1");
    await new Promise((resolve) => setTimeout(resolve, 40));
    await append(store, "k2");

    expect((await readdir(writerDir)).sort()).toEqual([
      "00000001.ndjson",
      "00000002.ndjson.open",
    ]);
  });

  it("closes the open segment after a quiet period", async () => {
    const { store, writerDir } = await fixture({ idleCloseMs: 250 });
    await append(store, "k1");
    expect(await readdir(writerDir)).toEqual(["00000001.ndjson.open"]);

    // The close runs in the background and fsyncs first, so a busy disk can delay it.
    await vi.waitFor(
      async () => expect(await readdir(writerDir)).toEqual(["00000001.ndjson"]),
      { timeout: 4000, interval: 20 },
    );

    await append(store, "k2");
    expect((await readdir(writerDir)).sort()).toEqual([
      "00000001.ndjson",
      "00000002.ndjson.open",
    ]);
  });
});

describe("FsSegmentStore recovery", () => {
  it("picks up the seq and ids from disk in a new process", async () => {
    const { store, create } = await fixture();
    await append(store, "k1");
    await append(store, "k2");
    await store.close();

    const reopened = create();
    const retry = await append(reopened, "k2");
    const next = await append(reopened, "k3");

    expect(retry.duplicate).toBe(true);
    expect(retry.entry.seq).toBe(2);
    expect(next.entry.seq).toBe(3);
  });

  it("continues an open segment a killed process left behind", async () => {
    const { store, create, writerDir } = await fixture();
    await append(store, "k1");
    // No close: the process is gone and the segment is still open.

    const reopened = create();
    const next = await append(reopened, "k2");
    await reopened.close();

    expect(next.entry.seq).toBe(2);
    expect(await readdir(writerDir)).toEqual(["00000001.ndjson"]);
    expect((await readAll(reopened)).map((entry) => entry.seq)).toEqual([1, 2]);
  });

  it("ignores a partial last line when reading and removes it on the next append", async () => {
    const { store, create, writerDir } = await fixture();
    await append(store, "k1");
    const path = join(writerDir, "00000001.ndjson.open");
    await appendFile(path, '{"id":"cut-off-mid-wri');

    const reader = create();
    const read = await reader.read({ writer: A, seqStart: 1, open: true });
    expect(read.entries.map((entry) => entry.seq)).toEqual([1]);
    expect(read.damaged).toBe(0);

    const next = await append(reader, "k2");
    expect(next.entry.seq).toBe(2);
    const contents = await readFile(path, "utf8");
    expect(contents).not.toContain("cut-off");
    expect(contents.endsWith("\n")).toBe(true);
    expect(contents.split("\n").filter(Boolean)).toHaveLength(2);
  });

  it("skips a damaged line and reports it", async () => {
    const { store, writerDir } = await fixture();
    await append(store, "k1");
    await append(store, "k2");
    await store.close();
    const path = join(writerDir, "00000001.ndjson");
    const [first, second] = (await readFile(path, "utf8")).split("\n");
    await writeFile(path, `${first}\nnot json at all\n${second}\n`);

    const read = await store.read({ writer: A, seqStart: 1, open: false });
    expect(read.entries.map((entry) => entry.seq)).toEqual([1, 2]);
    expect(read.damaged).toBe(1);
  });

  it("reads only what was appended since the last read", async () => {
    const { store } = await fixture();
    await append(store, "k1");
    const ref = { writer: A, seqStart: 1, open: true };
    const first = await store.read(ref);
    await append(store, "k2");
    const second = await store.read(ref, first.nextOffset);

    expect(first.entries.map((entry) => entry.seq)).toEqual([1]);
    expect(second.entries.map((entry) => entry.seq)).toEqual([2]);
  });

  it("still reads a segment that was closed after it was listed", async () => {
    const { store } = await fixture();
    await append(store, "k1");
    const [ref] = await store.listSegments(A);
    await store.close();

    expect(ref).toMatchObject({ writer: A, seqStart: 1, open: true });
    expect((await store.read(ref as NonNullable<typeof ref>)).entries).toHaveLength(1);
  });

  it("keeps a segment that was written again while the idle closer waited for its lock", async () => {
    const { store, writerDir, create } = await fixture();
    await append(store, "first");
    const path = join(writerDir, "00000001.ndjson.open");
    const old = new Date(Date.now() - 60_000);
    await utimes(path, old, old);

    const janitor = create();
    const lock = janitor["lock"].bind(janitor);
    janitor["lock"] = async (writer) => {
      janitor["lock"] = lock;
      await append(store, "fresh");
      return lock(writer);
    };
    expect(await janitor.closeIdleSegments(1000)).toBe(0);
    expect(await readdir(writerDir)).toEqual(["00000001.ndjson.open"]);
  });

  it("closes segments abandoned by a dead process", async () => {
    const { store, create, writerDir } = await fixture();
    await append(store, "k1");
    const path = join(writerDir, "00000001.ndjson.open");
    const old = new Date(Date.now() - 60_000);
    await utimes(path, old, old);

    const janitor = create();
    expect(await janitor.closeIdleSegments(1000)).toBe(1);
    expect(await readdir(writerDir)).toEqual(["00000001.ndjson"]);
    expect(await janitor.closeIdleSegments(1000)).toBe(0);

    // The original process notices and starts a new segment.
    const next = await append(store, "k2");
    expect(next.entry.seq).toBe(2);
    expect((await readdir(writerDir)).sort()).toEqual([
      "00000001.ndjson",
      "00000002.ndjson.open",
    ]);
  });
});

describe("FsSegmentStore and other machines", () => {
  it("does not list a segment another machine still has open", async () => {
    const { store, root } = await fixture();
    const remote = "sim:b@beta";
    const dir = join(root, "sim~b@beta");
    await mkdir(dir, { recursive: true });
    const line = (seq: number) =>
      `${JSON.stringify(makeEntry({ writer: remote, seq, clock: seq }))}\n`;
    await writeFile(join(dir, "00000001.ndjson"), line(1));
    await writeFile(join(dir, "00000002.ndjson.open"), line(2));

    expect(await store.listWriters()).toEqual([remote]);
    expect(await store.listSegments(remote)).toMatchObject([
      { writer: remote, seqStart: 1, open: false },
    ]);
    expect(await store.listSegments(remote)).toHaveLength(1);
    expect(await store.closeIdleSegments(0)).toBe(0);
  });
});

describe("FsSegmentStore writer lock", () => {
  it("serializes two store instances that share a writer", async () => {
    const { store, create } = await fixture();
    const other = create();
    const results = await Promise.all(
      Array.from({ length: 40 }, (_, index) =>
        append(index % 2 === 0 ? store : other, `k${index}`),
      ),
    );
    await store.close();
    await other.close();

    expect(results.map((result) => result.entry.seq).sort((a, b) => a - b)).toEqual(
      Array.from({ length: 40 }, (_, index) => index + 1),
    );
    expect((await readAll(store)).map((entry) => entry.seq)).toEqual(
      Array.from({ length: 40 }, (_, index) => index + 1),
    );
  });

  it("takes over a lock whose owner is gone", async () => {
    const { store, lockDir } = await fixture();
    await mkdir(lockDir, { recursive: true });
    // No process has this pid.
    await writeFile(join(lockDir, `${A_DIR}.lock`), "2147483646 dead-owner");

    expect((await append(store, "k1")).entry.seq).toBe(1);
    expect(await readdir(lockDir)).toEqual(["recovery.sqlite"]);
  });

  it("gives up with a collision error when a live process keeps the lock", async () => {
    const { store, lockDir } = await fixture({ lockTimeoutMs: 60 });
    await mkdir(lockDir, { recursive: true });
    await writeFile(join(lockDir, `${A_DIR}.lock`), `${process.pid} held-by-this-test`);

    // A stalled live process may resume at any time.
    await utimes(join(lockDir, `${A_DIR}.lock`), new Date(0), new Date(0));
    await expect(append(store, "k1")).rejects.toThrow(WriterCollisionError);
  });

  it("does not make different writers wait on each other", async () => {
    const { store, lockDir } = await fixture({ lockTimeoutMs: 60 });
    await mkdir(lockDir, { recursive: true });
    await writeFile(join(lockDir, `${A_DIR}.lock`), `${process.pid} held-by-this-test`);

    const other = `sim:b@${HOST}`;
    expect((await append(store, "k1", other)).entry.seq).toBe(1);
  });
});

describe("Log", () => {
  const draft = (idemKey: string, clock = 1) => {
    const { id: _id, seq: _seq, writer: _writer, ...rest } = makeEntry({
      writer: A,
      seq: 1,
      clock,
      idemKey,
    });

    return rest;
  };

  it("derives the id from the writer and idempotency key and skips a replay", async () => {
    const { store } = await fixture();
    const log = new Log(store, A);

    const first = await log.append(draft("tool-call-1"));
    const replay = await log.append(draft("tool-call-1", 99));

    expect(first.entry.id).toBe(deriveEntryId(A, "tool-call-1"));
    expect(first.entry.writer).toBe(A);
    expect(replay).toEqual({ entry: first.entry, duplicate: true });
  });

  it("raises a stale draft clock under the shared writer lock", async () => {
    const { store, create } = await fixture();
    const first = new Log(store, A);
    const other = new Log(create(), A);
    await first.append(draft("current", 50));
    const { entry } = await other.append(draft("stale", 2));
    expect(entry).toMatchObject({ seq: 2, clock: 51 });
  });

  it("reads every writer, optionally above a per-writer seq", async () => {
    const { store } = await fixture();
    const other = `sim:b@${HOST}`;
    const mine = new Log(store, A);
    const theirs = new Log(store, other);
    for (const key of ["k1", "k2", "k3"]) {
      await mine.append(draft(key));
    }
    await theirs.append(draft("k1"));
    await mine.close();
    await theirs.close();

    const collect = async (since?: Record<string, number>) => {
      const seen: string[] = [];
      for await (const entry of mine.read(since)) {
        seen.push(`${entry.writer}#${entry.seq}`);
      }

      return seen;
    };

    expect(await collect()).toEqual([`${A}#1`, `${A}#2`, `${A}#3`, `${other}#1`]);
    expect(await collect({ [A]: 2 })).toEqual([`${A}#3`, `${other}#1`]);
  });
});

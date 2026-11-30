import { randomUUID } from "node:crypto";
import {
  type FileHandle,
  link,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  stat,
  unlink,
} from "node:fs/promises";
import { hostname } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { gunzipSync, gzipSync } from "node:zlib";

import { LogError, WriterCollisionError, formatError, isNodeError } from "../../util/errors.js";
import type { BloomFilter } from "../bloom.js";
import { type Entry, type WriterId, hostOf, parseEntry } from "../entry.js";
import type { FoldDump } from "../fold/rules.js";
import { type RetainedEntry, type Snapshot, snapshotRef } from "../snapshot.js";
import { writerDirName, writerFromDirName } from "../writer.js";
import type {
  AppendResult,
  SegmentRead,
  SegmentRef,
  SnapshotRef,
  WritableSegmentStore,
} from "./segmentStore.js";

export type FsSegmentStoreOptions = {
  /** Directory that holds one directory per writer. This is what file sync shares. */
  root: string;
  /** Where writer locks live. Kept outside `root` so they are never synced. */
  lockDir?: string;
  /** This machine. Open segments of writers on other machines are not listed. */
  host?: string;
  /** Rotate the open segment once it reaches this size. */
  maxSegmentBytes?: number;
  /** Rotate the open segment once it is this old. */
  maxSegmentAgeMs?: number;
  /** Close the open segment after this long without a write. 0 disables. */
  idleCloseMs?: number;
  /** Longest time written entries may sit unflushed. */
  fsyncIntervalMs?: number;
  /** How long to wait for another process that holds the writer lock. */
  lockTimeoutMs?: number;
};

const SNAPSHOT_DIR = "__snapshot__";
const SEGMENT_NAME = /^(\d+)\.ndjson(\.open)?$/;
const SNAPSHOT_NAME = /^(\d+)-(\d+)-([0-9a-f]+)-([0-9a-f]+)\.snap$/;
const SEQ_DIGITS = 8;
const CLOCK_DIGITS = 12;
const DIR_MODE = 0o700;
const FILE_MODE = 0o600;
const NEWLINE = 0x0a;

type SegmentFile = {
  seqStart: number;
  open: boolean;
  name: string;
};

type OpenSegment = {
  seqStart: number;
  path: string;
  bytes: number;
  openedAtMs: number;
  handle: FileHandle;
};

type WriterState = {
  writer: WriterId;
  dir: string;
  lastSeq: number;
  writerClock: number;
  /** Every entry this writer has on disk, for the idempotency check. */
  ids: Map<string, Entry>;
  /** Bytes already read per segment, keyed by seqStart. */
  scanned: Map<number, number>;
  /** Closed segments read to the end. They never change again. */
  sealed: Set<number>;
  open: OpenSegment | null;
  /** Serializes appends within this process. */
  queue: Promise<unknown>;
  unflushed: boolean;
  fsyncTimer: NodeJS.Timeout | null;
  idleTimer: NodeJS.Timeout | null;
};

/**
 * Segments as NDJSON files, one directory per writer:
 *
 *   <root>/<writer>/<seqStart>.ndjson        closed, immutable
 *   <root>/<writer>/<seqStart>.ndjson.open   still being appended to
 *   <root>/__snapshot__/<clock>-<id>.snap    gzip NDJSON
 *
 * A process only ever appends under its own writer's directory, so writers
 * never contend with each other. Processes that share a writer (several CLI
 * calls from one agent session) take a short lock on that one directory.
 *
 * Pruning must leave each writer's newest segment in place: the next seq for a
 * writer is recovered from its files.
 */
export class FsSegmentStore implements WritableSegmentStore {
  private readonly root: string;
  private readonly lockDir: string;
  private readonly host: string;
  private readonly maxSegmentBytes: number;
  private readonly maxSegmentAgeMs: number;
  private readonly idleCloseMs: number;
  private readonly fsyncIntervalMs: number;
  private readonly lockTimeoutMs: number;
  private readonly writers = new Map<WriterId, WriterState>();

  constructor(options: FsSegmentStoreOptions) {
    this.root = options.root;
    this.lockDir = options.lockDir ?? join(dirname(options.root), "locks");
    this.host = options.host ?? hostname();
    this.maxSegmentBytes = options.maxSegmentBytes ?? 1024 * 1024;
    this.maxSegmentAgeMs = options.maxSegmentAgeMs ?? 24 * 60 * 60 * 1000;
    this.idleCloseMs = options.idleCloseMs ?? 2000;
    this.fsyncIntervalMs = options.fsyncIntervalMs ?? 50;
    this.lockTimeoutMs = options.lockTimeoutMs ?? 5000;
  }

  async listWriters(): Promise<WriterId[]> {
    const writers: WriterId[] = [];
    for (const name of await readdirOrEmpty(this.root)) {
      const writer = writerFromDirName(name);
      if (writer !== null) {
        writers.push(writer);
      }
    }

    return writers.sort();
  }

  async stamp(writer: WriterId): Promise<string> {
    // File sync may expose a prefix ending exactly on a line boundary.
    // Extending that closed file need not change the directory's mtime.
    const refs = await this.listSegments(writer);
    return refs.map((ref) => `${ref.seqStart}:${ref.open ? "open" : ref.size}`).join(",");
  }

  async listSegments(writer: WriterId, sinceSeq = 0): Promise<SegmentRef[]> {
    const local = hostOf(writer) === this.host;
    const files = (await this.segmentFiles(this.writerDir(writer))).filter(
      // An open segment on another machine may be mid-write or mid-sync.
      (file) => !file.open || local,
    );

    // The last segment that starts at or before `sinceSeq` may still hold it.
    let first = 0;
    files.forEach((file, index) => {
      if (file.seqStart <= sinceSeq) {
        first = index;
      }
    });

    const refs: SegmentRef[] = [];
    for (const file of files.slice(first)) {
      const info = await statOrNull(join(this.writerDir(writer), file.name));
      if (info !== null) {
        refs.push({ writer, seqStart: file.seqStart, open: file.open, size: info.size });
      }
    }

    return refs;
  }

  async read(ref: SegmentRef, fromOffset = 0): Promise<SegmentRead> {
    const dir = this.writerDir(ref.writer);
    // The writer may close the segment between a listing and this read.
    for (const isOpen of [ref.open, !ref.open]) {
      try {
        return parseSegment(
          await readFile(join(dir, segmentName(ref.seqStart, isOpen))),
          fromOffset,
        );
      } catch (error) {
        if (!isNodeError(error) || error.code !== "ENOENT") {
          throw new LogError(
            `Failed to read segment ${ref.writer}/${ref.seqStart}: ${formatError(error)}`,
            "segment-read-failed",
            { cause: error },
          );
        }
      }
    }

    return { entries: [], nextOffset: fromOffset, damaged: 0 };
  }

  async write(writer: WriterId, seqStart: number, entries: Entry[]): Promise<SegmentRef> {
    const dir = this.writerDir(writer);
    const path = join(dir, segmentName(seqStart, false));
    await mkdir(dir, { recursive: true, mode: DIR_MODE });
    if (!(await exists(path))) {
      await writeAtomic(path, Buffer.from(entries.map(toLine).join(""), "utf8"));
    }

    return { writer, seqStart, open: false };
  }

  async remove(ref: SegmentRef): Promise<void> {
    const dir = this.writerDir(ref.writer);
    await unlinkIfExists(join(dir, segmentName(ref.seqStart, ref.open)));
    const state = this.writers.get(ref.writer);
    if (state !== undefined) {
      state.scanned.delete(ref.seqStart);
      state.sealed.delete(ref.seqStart);
    }
  }

  async listSnapshots(): Promise<SnapshotRef[]> {
    const refs: SnapshotRef[] = [];
    for (const name of await readdirOrEmpty(join(this.root, SNAPSHOT_DIR))) {
      const match = SNAPSHOT_NAME.exec(name);
      if (match !== null) {
        refs.push({
          weight: Number(match[1]),
          clock: Number(match[2]),
          id: match[3] as string,
          rules: match[4] as string,
        });
      }
    }

    return refs.sort((a, b) => a.clock - b.clock || (a.id < b.id ? -1 : 1));
  }

  async readSnapshot(ref: SnapshotRef): Promise<Snapshot> {
    const path = join(this.root, SNAPSHOT_DIR, snapshotName(ref));
    try {
      return decodeSnapshot(gunzipSync(await readFile(path)).toString("utf8"));
    } catch (error) {
      throw new LogError(
        `Failed to read snapshot ${ref.id}: ${formatError(error)}`,
        "snapshot-read-failed",
        { cause: error },
      );
    }
  }

  async writeSnapshot(snapshot: Snapshot): Promise<SnapshotRef> {
    const ref = snapshotRef(snapshot);
    const dir = join(this.root, SNAPSHOT_DIR);
    const path = join(dir, snapshotName(ref));
    await mkdir(dir, { recursive: true, mode: DIR_MODE });
    // A sync tool may have replaced a previously read file since it was cached.
    // Publish the complete snapshot that authorized pruning, even if the name exists.
    await writeAtomic(path, gzipSync(Buffer.from(encodeSnapshot(snapshot), "utf8")));
    // File fsync alone does not persist the rename, or the creation of the
    // snapshot directory. Both must survive a crash before prune may run.
    await syncPath(dir);
    await syncPath(this.root);

    return ref;
  }

  async removeSnapshot(ref: SnapshotRef): Promise<void> {
    await unlinkIfExists(join(this.root, SNAPSHOT_DIR, snapshotName(ref)));
  }

  append(writer: WriterId, id: string, make: (seq: number, writerClock: number) => Entry): Promise<AppendResult> {
    const state = this.stateFor(writer);

    return this.serialize(state, async () => {
      const release = await this.lock(writer);
      try {
        await this.refresh(state);

        const existing = state.ids.get(id);
        if (existing !== undefined) {
          return { entry: existing, duplicate: true };
        }

        const entry = make(state.lastSeq + 1, state.writerClock);
        const line = Buffer.from(toLine(entry), "utf8");
        const segment = await this.segmentForAppend(state, entry.seq, line.byteLength);
        await segment.handle.appendFile(line);

        segment.bytes += line.byteLength;
        state.scanned.set(segment.seqStart, segment.bytes);
        state.lastSeq = entry.seq;
        state.writerClock = Math.max(state.writerClock, entry.clock);
        state.ids.set(entry.id, entry);
        this.scheduleFlush(state);
        this.scheduleIdleClose(state);

        return { entry, duplicate: false };
      } finally {
        await release();
      }
    });
  }

  closeWriter(writer: WriterId): Promise<void> {
    const state = this.writers.get(writer);
    if (state === undefined) {
      return Promise.resolve();
    }

    return this.serialize(state, async () => {
      this.clearTimers(state);
      if (state.open === null) {
        return;
      }
      const release = await this.lock(writer);
      try {
        // Another process sharing this writer may already have closed it.
        await this.refresh(state);
        await this.closeOpenSegment(state);
      } finally {
        await release();
      }
    });
  }

  async close(): Promise<void> {
    await Promise.all([...this.writers.keys()].map((writer) => this.closeWriter(writer)));
  }

  /**
   * Close open segments on this machine that nobody has written to for
   * `idleMs`, for example after their process was killed. Without this a dead
   * session's last entries would never become visible to other machines.
   */
  async closeIdleSegments(idleMs: number, nowMs = Date.now()): Promise<number> {
    let closed = 0;
    for (const writer of await this.listWriters()) {
      if (hostOf(writer) !== this.host) {
        continue;
      }
      const dir = this.writerDir(writer);
      for (const file of await this.segmentFiles(dir)) {
        if (!file.open) {
          continue;
        }
        const info = await statOrNull(join(dir, file.name));
        if (info === null || nowMs - info.mtimeMs < idleMs) {
          continue;
        }
        const state = this.stateFor(writer);
        if (await this.closeIfIdle(state, file.seqStart, idleMs, nowMs)) {
          closed += 1;
        }
      }
    }

    return closed;
  }

  private writerDir(writer: WriterId): string {
    return join(this.root, writerDirName(writer));
  }

  private stateFor(writer: WriterId): WriterState {
    let state = this.writers.get(writer);
    if (state === undefined) {
      state = {
        writer,
        dir: this.writerDir(writer),
        lastSeq: 0,
        writerClock: 0,
        ids: new Map(),
        scanned: new Map(),
        sealed: new Set(),
        open: null,
        queue: Promise.resolve(),
        unflushed: false,
        fsyncTimer: null,
        idleTimer: null,
      };
      this.writers.set(writer, state);
    }

    return state;
  }

  private serialize<T>(state: WriterState, task: () => Promise<T>): Promise<T> {
    const run = state.queue.then(task, task);
    state.queue = run.catch(() => undefined);

    return run;
  }

  private async segmentFiles(dir: string): Promise<SegmentFile[]> {
    const files: SegmentFile[] = [];
    for (const name of await readdirOrEmpty(dir)) {
      const match = SEGMENT_NAME.exec(name);
      if (match !== null) {
        files.push({ seqStart: Number(match[1]), open: match[2] !== undefined, name });
      }
    }

    return files.sort((a, b) => a.seqStart - b.seqStart || Number(a.open) - Number(b.open));
  }

  /**
   * Bring the in-memory view of this writer up to date with its directory.
   * Another process sharing the writer may have appended, rotated, or closed
   * a segment since this one last looked. Caller holds the writer lock.
   */
  private async refresh(state: WriterState): Promise<void> {
    const files = await this.segmentFiles(state.dir);
    const onDiskOpen = files.filter((file) => file.open);
    const current = onDiskOpen[onDiskOpen.length - 1];

    if (state.open !== null && (current === undefined || current.seqStart !== state.open.seqStart)) {
      // Someone else closed or replaced the segment this process had open.
      await state.open.handle.close().catch(() => undefined);
      state.open = null;
    }

    for (const file of files) {
      if (state.sealed.has(file.seqStart) && !file.open) {
        continue;
      }
      const path = join(state.dir, file.name);
      const consumed = state.scanned.get(file.seqStart) ?? 0;
      const info = await statOrNull(path);
      if (info === null) {
        continue;
      }
      if (info.size > consumed) {
        const buffer = await readFile(path);
        const read = parseSegment(buffer, consumed);
        for (const entry of read.entries) {
          state.ids.set(entry.id, entry);
          state.lastSeq = Math.max(state.lastSeq, entry.seq);
          state.writerClock = Math.max(state.writerClock, entry.clock);
        }
        state.scanned.set(file.seqStart, read.nextOffset);
        if (state.open?.seqStart === file.seqStart) {
          state.open.bytes = read.nextOffset;
        }

        if (file.open && read.nextOffset < buffer.byteLength) {
          // A write was cut short by a crash. Drop the partial line so the
          // next append starts on a clean line.
          const handle = await open(path, "r+");
          try {
            await handle.truncate(read.nextOffset);
          } finally {
            await handle.close();
          }
        }
      }
      if (!file.open) {
        state.sealed.add(file.seqStart);
      }
    }

    // More than one open segment means a rotation was interrupted. Keep the
    // newest open and close the rest.
    for (const stale of onDiskOpen.slice(0, -1)) {
      await rename(
        join(state.dir, stale.name),
        join(state.dir, segmentName(stale.seqStart, false)),
      );
      state.sealed.add(stale.seqStart);
    }

    if (state.open === null && current !== undefined) {
      const path = join(state.dir, current.name);
      const info = await stat(path);
      state.open = {
        seqStart: current.seqStart,
        path,
        bytes: state.scanned.get(current.seqStart) ?? 0,
        openedAtMs: info.birthtimeMs > 0 ? info.birthtimeMs : info.mtimeMs,
        handle: await open(path, "a", FILE_MODE),
      };
    }
  }

  private async segmentForAppend(
    state: WriterState,
    seq: number,
    lineBytes: number,
  ): Promise<OpenSegment> {
    const current = state.open;
    if (current !== null) {
      const full = current.bytes > 0 && current.bytes + lineBytes > this.maxSegmentBytes;
      const old = Date.now() - current.openedAtMs > this.maxSegmentAgeMs;
      if (!full && !old) {
        return current;
      }
      await this.closeOpenSegment(state);
    }

    await mkdir(state.dir, { recursive: true, mode: DIR_MODE });
    const path = join(state.dir, segmentName(seq, true));
    const segment: OpenSegment = {
      seqStart: seq,
      path,
      bytes: 0,
      openedAtMs: Date.now(),
      handle: await open(path, "a", FILE_MODE),
    };
    state.open = segment;

    return segment;
  }

  /** Flush and rename the open segment to its closed name. Caller holds the lock. */
  private async closeOpenSegment(state: WriterState): Promise<void> {
    const segment = state.open;
    if (segment === null) {
      return;
    }
    state.open = null;
    state.unflushed = false;
    try {
      await segment.handle.sync();
    } finally {
      await segment.handle.close();
    }

    if (segment.bytes === 0) {
      await unlinkIfExists(segment.path);
      state.scanned.delete(segment.seqStart);

      return;
    }
    await rename(segment.path, join(state.dir, segmentName(segment.seqStart, false)));
    state.sealed.add(segment.seqStart);
  }

  private scheduleFlush(state: WriterState): void {
    state.unflushed = true;
    if (state.fsyncTimer !== null) {
      return;
    }
    state.fsyncTimer = setTimeout(() => {
      state.fsyncTimer = null;
      void this.serialize(state, async () => {
        if (state.unflushed && state.open !== null) {
          state.unflushed = false;
          await state.open.handle.sync();
        }
      }).catch(() => undefined);
    }, this.fsyncIntervalMs);
    state.fsyncTimer.unref();
  }

  private scheduleIdleClose(state: WriterState): void {
    if (this.idleCloseMs <= 0 || state.open === null) {
      return;
    }
    if (state.idleTimer !== null) {
      clearTimeout(state.idleTimer);
    }
    const { seqStart } = state.open;
    state.idleTimer = setTimeout(() => {
      state.idleTimer = null;
      void this.closeIfIdle(state, seqStart, this.idleCloseMs, Date.now()).catch(() => undefined);
    }, this.idleCloseMs);
    state.idleTimer.unref();
  }

  private closeIfIdle(state: WriterState, seqStart: number, idleMs: number, nowMs: number): Promise<boolean> {
    return this.serialize(state, async () => {
      const release = await this.lock(state.writer);
      try {
        await this.refresh(state);
        if (state.open?.seqStart !== seqStart) {
          return false;
        }
        const { mtimeMs } = await state.open.handle.stat();
        if (nowMs - mtimeMs < idleMs) {
          this.scheduleIdleClose(state);
          return false;
        }
        await this.closeOpenSegment(state);
        return true;
      } finally {
        await release();
      }
    });
  }

  private clearTimers(state: WriterState): void {
    if (state.fsyncTimer !== null) {
      clearTimeout(state.fsyncTimer);
      state.fsyncTimer = null;
    }
    if (state.idleTimer !== null) {
      clearTimeout(state.idleTimer);
      state.idleTimer = null;
    }
  }

  /**
   * Take the lock for one writer's directory. Held only for the duration of
   * an append, so waits are short. A lock left behind by a process that died
   * is taken over.
   */
  private async lock(writer: WriterId): Promise<() => Promise<void>> {
    const path = join(this.lockDir, `${writerDirName(writer)}.lock`);
    const token = `${process.pid} ${randomUUID()}`;
    const deadline = Date.now() + this.lockTimeoutMs;
    await mkdir(this.lockDir, { recursive: true, mode: DIR_MODE });

    for (;;) {
      if (await createLock(path, token)) {
        return async () => {
          if ((await readFile(path, "utf8").catch(() => null)) === token) {
            await unlinkIfExists(path);
          }
        };
      }

      if (await this.takeOverIfStale(path)) {
        continue;
      }
      if (Date.now() > deadline) {
        throw new WriterCollisionError(writer);
      }
      await sleep(1 + Math.random() * 4);
    }
  }

  private async takeOverIfStale(path: string): Promise<boolean> {
    const owner = async () => {
      try {
        return await readFile(path, "utf8");
      } catch (error) {
        if (isNodeError(error) && error.code === "ENOENT") {
          return null;
        }
        throw error;
      }
    };
    const token = await owner();
    if (token === null) {
      return true;
    }
    const pid = Number(token.split(" ")[0]);
    if (!Number.isSafeInteger(pid) || pid <= 0 || isAlive(pid)) {
      return false;
    }

    // Serialize competing reapers with a kernel-released SQLite lock. Once
    // inside, only unlink the token belonging to the confirmed dead process.
    // Ordinary appends never open this local recovery database.
    const guard = new DatabaseSync(join(this.lockDir, "recovery.sqlite"));
    try {
      try {
        guard.exec("BEGIN IMMEDIATE");
      } catch (error) {
        if (error instanceof Error && "errcode" in error && error.errcode === 5) {
          return false;
        }
        throw error;
      }
      if (await owner() === token) {
        await unlinkIfExists(path);
      }
      return true;
    } finally {
      guard.close();
    }
  }
}

/**
 * Create the lock file with its owner already written in it. Writing to a
 * temporary file and hard-linking it into place means a process killed
 * half-way never leaves an empty lock that nobody can attribute.
 */
async function createLock(path: string, token: string): Promise<boolean> {
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    const handle = await open(temp, "wx", FILE_MODE);
    try {
      await handle.writeFile(token, "utf8");
    } finally {
      await handle.close();
    }
    await link(temp, path);

    return true;
  } catch (error) {
    if (isNodeError(error) && error.code === "EEXIST") {
      return false;
    }
    throw new LogError(
      `Failed to create writer lock ${path}: ${formatError(error)}`,
      "writer-lock-failed",
      { cause: error },
    );
  } finally {
    await unlinkIfExists(temp);
  }
}

function segmentName(seqStart: number, isOpen: boolean): string {
  return `${String(seqStart).padStart(SEQ_DIGITS, "0")}.ndjson${isOpen ? ".open" : ""}`;
}

/** Weight, clock, id and rules tag, so a snapshot can be ranked from its name. */
function snapshotName(ref: SnapshotRef): string {
  const padded = (value: number) => String(value).padStart(CLOCK_DIGITS, "0");

  return `${padded(ref.weight)}-${padded(ref.clock)}-${ref.id}-${ref.rules}.snap`;
}

function toLine(entry: Entry): string {
  return `${JSON.stringify(entry)}\n`;
}

/**
 * Read complete lines from `fromOffset`. A last line with no newline is a
 * write in progress, or one cut short by a crash, and is left unread.
 */
function parseSegment(buffer: Buffer, fromOffset: number): SegmentRead {
  const end = buffer.lastIndexOf(NEWLINE) + 1;
  if (end <= fromOffset) {
    return {
      entries: [],
      nextOffset: fromOffset,
      damaged: 0,
      partial: buffer.byteLength > fromOffset,
    };
  }

  const entries: Entry[] = [];
  let damaged = 0;
  for (const line of buffer.subarray(fromOffset, end).toString("utf8").split("\n")) {
    if (line.length === 0) {
      continue;
    }
    try {
      entries.push(parseEntry(JSON.parse(line)));
    } catch {
      damaged += 1;
    }
  }

  return { entries, nextOffset: end, damaged, partial: end < buffer.byteLength };
}

type SnapshotHeader = Omit<Snapshot, "state" | "entries" | "bloom">;

type SnapshotRow =
  | { t: "bloom"; v: BloomFilter }
  | { t: "head"; v: FoldDump["heads"][number] }
  | { t: "doc"; v: FoldDump["docs"][number] }
  | { t: "conflict"; v: FoldDump["conflicts"][number] }
  | { t: "flag"; v: FoldDump["flags"][number] }
  | { t: "entry"; v: RetainedEntry };

/** Header line, then one row per piece of state, then the retained entries. */
function encodeSnapshot(snapshot: Snapshot): string {
  const { state, entries, bloom, ...header } = snapshot;
  const rows: SnapshotRow[] = [
    ...(bloom ?? []).map((v): SnapshotRow => ({ t: "bloom", v })),
    ...state.heads.map((v): SnapshotRow => ({ t: "head", v })),
    ...state.docs.map((v): SnapshotRow => ({ t: "doc", v })),
    ...state.conflicts.map((v): SnapshotRow => ({ t: "conflict", v })),
    ...state.flags.map((v): SnapshotRow => ({ t: "flag", v })),
    ...entries.map((v): SnapshotRow => ({ t: "entry", v })),
  ];

  return [header, ...rows].map((row) => `${JSON.stringify(row)}\n`).join("");
}

function decodeSnapshot(text: string): Snapshot {
  const lines = text.split("\n").filter((line) => line.length > 0);
  const header = JSON.parse(lines[0] ?? "null") as SnapshotHeader | null;
  if (header === null || typeof header.id !== "string") {
    throw new Error("Snapshot has no header.");
  }

  const state: FoldDump = { heads: [], docs: [], conflicts: [], flags: [] };
  const entries: RetainedEntry[] = [];
  const bloom: BloomFilter[] = [];
  for (const line of lines.slice(1)) {
    const row = JSON.parse(line) as SnapshotRow;
    switch (row.t) {
      case "bloom":
        bloom.push(row.v);
        break;
      case "head":
        state.heads.push(row.v);
        break;
      case "doc":
        state.docs.push(row.v);
        break;
      case "conflict":
        state.conflicts.push(row.v);
        break;
      case "flag":
        state.flags.push(row.v);
        break;
      case "entry":
        entries.push(row.v);
        break;
    }
  }

  return { ...header, state, entries, bloom };
}

async function syncPath(path: string): Promise<void> {
  const handle = await open(path, "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function writeAtomic(path: string, contents: Buffer): Promise<void> {
  const temp = `${path}.tmp-${randomUUID()}`;
  const handle = await open(temp, "wx", FILE_MODE);
  try {
    await handle.writeFile(contents);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temp, path);
}

async function readdirOrEmpty(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch (error) {
    if (isNodeError(error) && (error.code === "ENOENT" || error.code === "ENOTDIR")) {
      return [];
    }
    throw error;
  }
}

async function statOrNull(path: string) {
  try {
    return await stat(path);
  } catch (error) {
    if (isNodeError(error) && error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

async function exists(path: string): Promise<boolean> {
  return (await statOrNull(path)) !== null;
}

async function unlinkIfExists(path: string): Promise<void> {
  try {
    await unlink(path);
  } catch (error) {
    if (!isNodeError(error) || error.code !== "ENOENT") {
      throw error;
    }
  }
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);

    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to someone else.
    return isNodeError(error) && error.code === "EPERM";
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

import type { Entry, WriterId } from "../entry.js";
import type { Snapshot, SnapshotRef } from "../snapshot.js";

/** One run of a writer's entries, starting at `seqStart`. */
export type SegmentRef = {
  writer: WriterId;
  seqStart: number;
  /** Still being appended to by its writer. Readers on other machines skip these. */
  open: boolean;
  /**
   * How much there is to read, in the units `nextOffset` counts. Set by
   * listings. A reader that stopped at a lower offset has more to read, which
   * is how a file that was only partly delivered is picked up again.
   */
  size?: number;
};

export type { SnapshotRef } from "../snapshot.js";

export type SegmentRead = {
  entries: Entry[];
  /**
   * Where to resume reading this segment. Opaque to callers: pass it back as
   * `fromOffset` to read only what was appended since.
   */
  nextOffset: number;
  /** Complete lines that could not be read as entries and were skipped. */
  damaged: number;
  /**
   * True when the segment ends in a line with no newline: a write, or a
   * copy, that had not finished. There is more to come.
   */
  partial?: boolean;
};

/**
 * Where segments and snapshots live. Replication between machines is set
 * union over what this interface lists, so every implementation must treat a
 * closed segment as immutable.
 */
export interface SegmentStore {
  listWriters(): Promise<WriterId[]>;
  /**
   * A value that changes whenever the writer's set of segments changes
   * (created, closed, removed). It does not change when an open segment
   * grows. Lets a reader skip writers it has already caught up with.
   */
  stamp(writer: WriterId): Promise<string>;
  /** Segments that may hold entries at or after `sinceSeq`, in seq order. */
  listSegments(writer: WriterId, sinceSeq?: number): Promise<SegmentRef[]>;
  /** Read a segment. A partially written last line is left for the next read. */
  read(ref: SegmentRef, fromOffset?: number): Promise<SegmentRead>;
  /** Store a closed segment. Writing the same segment twice is a no-op. */
  write(writer: WriterId, seqStart: number, entries: Entry[]): Promise<SegmentRef>;
  remove(ref: SegmentRef): Promise<void>;
  listSnapshots(): Promise<SnapshotRef[]>;
  readSnapshot(ref: SnapshotRef): Promise<Snapshot>;
  writeSnapshot(snapshot: Snapshot): Promise<SnapshotRef>;
  removeSnapshot(ref: SnapshotRef): Promise<void>;
}

export type AppendResult = {
  entry: Entry;
  /** True when the writer already had an entry with this id and nothing was written. */
  duplicate: boolean;
};

/** A segment store this machine can append to. */
export interface WritableSegmentStore extends SegmentStore {
  /**
   * Append one entry for `writer`, or return the entry it already has with
   * this id. `make` receives the next seq for the writer. Processes that share
   * a writer are serialized; appends by different writers never wait on each
   * other.
   */
  append(writer: WriterId, id: string, make: (seq: number, writerClock: number) => Entry): Promise<AppendResult>;
  /** Close the writer's open segment so other machines can read it. */
  closeWriter(writer: WriterId): Promise<void>;
  /** Flush and close everything this process has open. */
  close(): Promise<void>;
  /**
   * Close segments on this machine that nobody has written to for `idleMs`,
   * such as those of a process that was killed. Returns how many.
   */
  closeIdleSegments?(idleMs: number): Promise<number>;
}

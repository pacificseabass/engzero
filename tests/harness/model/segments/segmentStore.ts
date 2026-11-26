import type { Entry, WriterId } from "../../../../src/engine/entry.js";
import type { Snapshot } from "../snapshot.js";

/** One immutable run of a writer's entries, starting at `seqStart`. */
export type SegmentRef = {
  writer: WriterId;
  seqStart: number;
  /** Still being appended to by its writer. Readers on other machines skip these. */
  open: boolean;
};

export type SnapshotRef = {
  id: string;
  clock: number;
};

/**
 * Where segments and snapshots live. Replication between machines is set
 * union over what this interface lists, so every implementation must treat a
 * closed segment as immutable.
 */
export interface SegmentStore {
  listWriters(): Promise<WriterId[]>;
  /** Segments that may hold entries at or after `sinceSeq`, in seq order. */
  listSegments(writer: WriterId, sinceSeq?: number): Promise<SegmentRef[]>;
  read(ref: SegmentRef): Promise<Entry[]>;
  /** Store a closed segment. Writing the same segment twice is a no-op. */
  write(writer: WriterId, seqStart: number, entries: Entry[]): Promise<SegmentRef>;
  remove(ref: SegmentRef): Promise<void>;
  listSnapshots(): Promise<SnapshotRef[]>;
  readSnapshot(ref: SnapshotRef): Promise<Snapshot>;
  writeSnapshot(snapshot: Snapshot): Promise<SnapshotRef>;
  removeSnapshot(ref: SnapshotRef): Promise<void>;
}

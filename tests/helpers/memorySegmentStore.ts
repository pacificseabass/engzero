import type { Entry, WriterId } from "../../src/engine/entry.js";
import type {
  SegmentRef,
  SegmentStore,
  SnapshotRef,
} from "../../src/engine/segments/segmentStore.js";
import type { Snapshot } from "../../src/engine/snapshot.js";

/** Segment store held in memory. One per simulated machine. */
export class MemorySegmentStore implements SegmentStore {
  private readonly segments = new Map<WriterId, Map<number, Entry[]>>();
  private readonly snapshots = new Map<string, Snapshot>();

  async listWriters(): Promise<WriterId[]> {
    return [...this.segments.keys()].sort();
  }

  async listSegments(writer: WriterId, sinceSeq = 0): Promise<SegmentRef[]> {
    const starts = [...(this.segments.get(writer)?.keys() ?? [])].sort((a, b) => a - b);
    // The last segment starting at or before `sinceSeq` may still hold it.
    let first = 0;
    for (let i = 0; i < starts.length; i += 1) {
      if ((starts[i] as number) <= sinceSeq) {
        first = i;
      }
    }

    return starts.slice(first).map((seqStart) => ({ writer, seqStart, open: false }));
  }

  async read(ref: SegmentRef): Promise<Entry[]> {
    const entries = this.segments.get(ref.writer)?.get(ref.seqStart);
    if (entries === undefined) {
      throw new Error(`No segment ${ref.writer}/${ref.seqStart}.`);
    }

    return entries.map((entry) => structuredClone(entry));
  }

  async write(writer: WriterId, seqStart: number, entries: Entry[]): Promise<SegmentRef> {
    const byStart = this.segments.get(writer) ?? new Map<number, Entry[]>();
    if (!byStart.has(seqStart)) {
      byStart.set(
        seqStart,
        entries.map((entry) => structuredClone(entry)),
      );
    }
    this.segments.set(writer, byStart);

    return { writer, seqStart, open: false };
  }

  async remove(ref: SegmentRef): Promise<void> {
    this.segments.get(ref.writer)?.delete(ref.seqStart);
  }

  async listSnapshots(): Promise<SnapshotRef[]> {
    return [...this.snapshots.values()]
      .map((snapshot) => ({ id: snapshot.id, clock: snapshot.clock }))
      .sort((a, b) => a.clock - b.clock || (a.id < b.id ? -1 : 1));
  }

  async readSnapshot(ref: SnapshotRef): Promise<Snapshot> {
    const snapshot = this.snapshots.get(ref.id);
    if (snapshot === undefined) {
      throw new Error(`No snapshot ${ref.id}.`);
    }

    return snapshot;
  }

  async writeSnapshot(snapshot: Snapshot): Promise<SnapshotRef> {
    this.snapshots.set(snapshot.id, snapshot);

    return { id: snapshot.id, clock: snapshot.clock };
  }

  async removeSnapshot(ref: SnapshotRef): Promise<void> {
    this.snapshots.delete(ref.id);
  }
}

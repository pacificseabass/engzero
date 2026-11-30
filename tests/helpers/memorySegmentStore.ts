import type { Entry, WriterId } from "../../src/engine/entry.js";
import type {
  AppendResult,
  SegmentRead,
  SegmentRef,
  SnapshotRef,
  WritableSegmentStore,
} from "../../src/engine/segments/segmentStore.js";
import { type Snapshot, snapshotRef } from "../../src/engine/snapshot.js";

/**
 * Segment store held in memory. Stands in for the filesystem in tests and is
 * one simulated machine's disk in the harness. Every append is its own closed
 * segment.
 */
export class MemorySegmentStore implements WritableSegmentStore {
  private readonly segments = new Map<WriterId, Map<number, Entry[]>>();
  private readonly snapshots = new Map<string, Snapshot>();
  private readonly lastSeq = new Map<WriterId, number>();
  private readonly writerClocks = new Map<WriterId, number>();
  private readonly ids = new Map<WriterId, Map<string, Entry>>();
  private readonly stamps = new Map<WriterId, number>();

  async listWriters(): Promise<WriterId[]> {
    return [...this.segments.keys()].sort();
  }

  async stamp(writer: WriterId): Promise<string> {
    return String(this.stamps.get(writer) ?? 0);
  }

  async listSegments(writer: WriterId, sinceSeq = 0): Promise<SegmentRef[]> {
    const starts = [...(this.segments.get(writer)?.keys() ?? [])].sort((a, b) => a - b);
    // The last segment starting at or before `sinceSeq` may still hold it.
    let first = 0;
    starts.forEach((seqStart, index) => {
      if (seqStart <= sinceSeq) {
        first = index;
      }
    });

    return starts.slice(first).map((seqStart) => ({
      writer,
      seqStart,
      open: false,
      size: this.segments.get(writer)?.get(seqStart)?.length ?? 0,
    }));
  }

  async read(ref: SegmentRef, fromOffset = 0): Promise<SegmentRead> {
    const entries = this.segments.get(ref.writer)?.get(ref.seqStart) ?? [];

    return {
      entries: entries.slice(fromOffset).map((entry) => structuredClone(entry)),
      nextOffset: Math.max(fromOffset, entries.length),
      damaged: 0,
    };
  }

  async write(writer: WriterId, seqStart: number, entries: Entry[]): Promise<SegmentRef> {
    const byStart = this.segments.get(writer) ?? new Map<number, Entry[]>();
    if (!byStart.has(seqStart)) {
      byStart.set(
        seqStart,
        entries.map((entry) => structuredClone(entry)),
      );
      this.touch(writer);
    }
    this.segments.set(writer, byStart);

    return { writer, seqStart, open: false };
  }

  async remove(ref: SegmentRef): Promise<void> {
    if (this.segments.get(ref.writer)?.delete(ref.seqStart)) {
      this.touch(ref.writer);
    }
  }

  private touch(writer: WriterId): void {
    this.stamps.set(writer, (this.stamps.get(writer) ?? 0) + 1);
  }

  async listSnapshots(): Promise<SnapshotRef[]> {
    return [...this.snapshots.values()]
      .map(snapshotRef)
      .sort((a, b) => a.clock - b.clock || (a.id < b.id ? -1 : 1));
  }

  async readSnapshot(ref: SnapshotRef): Promise<Snapshot> {
    const snapshot = this.snapshots.get(ref.id);
    if (snapshot === undefined) {
      throw new Error(`No snapshot ${ref.id}.`);
    }

    return structuredClone(snapshot);
  }

  async writeSnapshot(snapshot: Snapshot): Promise<SnapshotRef> {
    if (!this.snapshots.has(snapshot.id)) {
      this.snapshots.set(snapshot.id, structuredClone(snapshot));
    }

    return snapshotRef(snapshot);
  }

  async removeSnapshot(ref: SnapshotRef): Promise<void> {
    this.snapshots.delete(ref.id);
  }

  async append(
    writer: WriterId,
    id: string,
    make: (seq: number, writerClock: number) => Entry,
  ): Promise<AppendResult> {
    const known = this.ids.get(writer) ?? new Map<string, Entry>();
    this.ids.set(writer, known);
    const existing = known.get(id);
    if (existing !== undefined) {
      return { entry: structuredClone(existing), duplicate: true };
    }

    const writerClock = this.writerClocks.get(writer) ?? 0;
    const entry = structuredClone(make((this.lastSeq.get(writer) ?? 0) + 1, writerClock));
    this.writerClocks.set(writer, Math.max(writerClock, entry.clock));
    this.lastSeq.set(writer, entry.seq);
    known.set(entry.id, entry);
    await this.write(writer, entry.seq, [entry]);

    return { entry: structuredClone(entry), duplicate: false };
  }

  async closeWriter(): Promise<void> {}

  async close(): Promise<void> {}
}

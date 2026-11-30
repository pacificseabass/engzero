import { type Entry, type WriterId, deriveEntryId, parseEntry } from "./entry.js";
import type { AppendResult, WritableSegmentStore } from "./segments/segmentStore.js";

/** Everything about an entry except what the log assigns: its id and seq. */
export type EntryDraft = Omit<Entry, "id" | "seq" | "writer">;

/**
 * One writer's view of the log: append as that writer, read everyone.
 *
 * Appending costs the entry, not the file. Reading goes through the segment
 * store, so the same code reads local segments and ones that arrived by sync.
 */
export class Log {
  constructor(
    private readonly store: WritableSegmentStore,
    readonly writer: WriterId,
  ) {}

  /**
   * Append a draft. If this writer already wrote an entry with the same
   * idempotency key, that entry is returned and nothing is written.
   */
  append(draft: EntryDraft): Promise<AppendResult> {
    const id = deriveEntryId(this.writer, draft.idemKey);

    return this.store.append(this.writer, id, (seq, writerClock) => parseEntry({
      ...draft,
      clock: Math.max(draft.clock, writerClock + 1),
      id,
      writer: this.writer,
      seq,
    }));
  }

  /**
   * Every entry in the store with a seq above `since[writer]`, one writer at
   * a time in seq order. Callers order across writers themselves.
   */
  async *read(since: Readonly<Record<WriterId, number>> = {}): AsyncGenerator<Entry> {
    for (const writer of await this.store.listWriters()) {
      const floor = since[writer] ?? 0;
      for (const ref of await this.store.listSegments(writer, floor + 1)) {
        const { entries } = await this.store.read(ref);
        for (const entry of entries) {
          if (entry.seq > floor) {
            yield entry;
          }
        }
      }
    }
  }

  /** Close this writer's open segment so other machines can read it. */
  close(): Promise<void> {
    return this.store.closeWriter(this.writer);
  }
}

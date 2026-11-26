import { describe, expect, it } from "vitest";

import { deriveEntryId, type Entry } from "../../src/engine/entry.js";
import type { WritableSegmentStore } from "../../src/engine/segments/segmentStore.js";
import { snapshotRef } from "../../src/engine/snapshot.js";
import { takeSnapshot } from "../../src/engine/takeSnapshot.js";
import { makeEntry } from "../harness/builders.js";
import { toyRules } from "../harness/toyRules.js";

const A = "sim:a@alpha";
const B = "sim:b@alpha";

function run(writer: string, from: number, to: number): Entry[] {
  const entries: Entry[] = [];
  for (let seq = from; seq <= to; seq += 1) {
    entries.push(makeEntry({ writer, seq, clock: seq, body: { value: `${writer}-${seq}` } }));
  }

  return entries;
}

/**
 * What every segment store must do, whatever it stores segments in. Run
 * against the filesystem and in-memory stores now, and against the hub
 * backends when they exist.
 */
export function describeSegmentStoreContract(
  name: string,
  create: () => Promise<WritableSegmentStore>,
): void {
  describe(`segment store contract: ${name}`, () => {
    it("starts empty", async () => {
      const store = await create();

      expect(await store.listWriters()).toEqual([]);
      expect(await store.listSegments(A)).toEqual([]);
      expect(await store.listSnapshots()).toEqual([]);
    });

    it("stores closed segments and lists them in seq order", async () => {
      const store = await create();
      await store.write(A, 4, run(A, 4, 6));
      await store.write(A, 1, run(A, 1, 3));
      await store.write(B, 1, run(B, 1, 2));

      expect(await store.listWriters()).toEqual([A, B]);
      expect(await store.listSegments(A)).toMatchObject([
        { writer: A, seqStart: 1, open: false },
        { writer: A, seqStart: 4, open: false },
      ]);
      // A listing says how much there is to read in each segment.
      for (const ref of await store.listSegments(A)) {
        expect(ref.size).toBe((await store.read(ref)).nextOffset);
      }
      expect((await store.read({ writer: A, seqStart: 4, open: false })).entries).toEqual(
        run(A, 4, 6),
      );
    });

    it("lists only segments that may hold entries at or after a seq", async () => {
      const store = await create();
      await store.write(A, 1, run(A, 1, 3));
      await store.write(A, 4, run(A, 4, 6));
      await store.write(A, 7, run(A, 7, 9));
      const starts = async (since: number) =>
        (await store.listSegments(A, since)).map((ref) => ref.seqStart);

      expect(await starts(1)).toEqual([1, 4, 7]);
      // Seq 5 lives in the segment that starts at 4.
      expect(await starts(5)).toEqual([4, 7]);
      expect(await starts(7)).toEqual([7]);
      expect(await starts(100)).toEqual([7]);
    });

    it("treats a closed segment as immutable", async () => {
      const store = await create();
      await store.write(A, 1, run(A, 1, 3));
      await store.write(A, 1, run(A, 1, 1));

      expect((await store.read({ writer: A, seqStart: 1, open: false })).entries).toHaveLength(3);
    });

    it("resumes a read from where the last one stopped", async () => {
      const store = await create();
      await store.write(A, 1, run(A, 1, 3));
      const ref = { writer: A, seqStart: 1, open: false };
      const first = await store.read(ref);
      const again = await store.read(ref, first.nextOffset);

      expect(first.entries).toHaveLength(3);
      expect(again.entries).toEqual([]);
      expect(again.nextOffset).toBe(first.nextOffset);
    });

    it("removes segments", async () => {
      const store = await create();
      await store.write(A, 1, run(A, 1, 3));
      await store.write(A, 4, run(A, 4, 6));
      await store.remove({ writer: A, seqStart: 1, open: false });

      expect((await store.listSegments(A)).map((ref) => ref.seqStart)).toEqual([4]);
      // Removing what is already gone is not an error.
      await store.remove({ writer: A, seqStart: 1, open: false });
    });

    it("appends with contiguous seqs per writer", async () => {
      const store = await create();
      const append = (writer: string, key: string) =>
        store.append(writer, deriveEntryId(writer, key), (seq) =>
          makeEntry({ writer, seq, clock: seq, idemKey: key }),
        );

      const results = [
        await append(A, "k1"),
        await append(B, "k1"),
        await append(A, "k2"),
        await append(A, "k3"),
      ];
      await store.close();

      expect(results.map((result) => [result.entry.writer, result.entry.seq])).toEqual([
        [A, 1],
        [B, 1],
        [A, 2],
        [A, 3],
      ]);
      expect(results.every((result) => !result.duplicate)).toBe(true);

      const stored: Entry[] = [];
      for (const ref of await store.listSegments(A)) {
        stored.push(...(await store.read(ref)).entries);
      }
      expect(stored.map((entry) => entry.seq)).toEqual([1, 2, 3]);
    });

    it("returns the existing entry when a write is retried", async () => {
      const store = await create();
      const id = deriveEntryId(A, "same");
      const first = await store.append(A, id, (seq) =>
        makeEntry({ writer: A, seq, clock: 1, idemKey: "same", body: { value: "first" } }),
      );
      const retry = await store.append(A, id, (seq) =>
        makeEntry({ writer: A, seq, clock: 9, idemKey: "same", body: { value: "retry" } }),
      );
      const next = await store.append(A, deriveEntryId(A, "other"), (seq) =>
        makeEntry({ writer: A, seq, clock: 2, idemKey: "other" }),
      );

      expect(first.duplicate).toBe(false);
      expect(retry.duplicate).toBe(true);
      expect(retry.entry).toEqual(first.entry);
      // The retry did not use up a seq.
      expect(next.entry.seq).toBe(2);
    });

    it("keeps every entry when one process appends concurrently", async () => {
      const store = await create();
      const results = await Promise.all(
        Array.from({ length: 50 }, (_, index) => {
          const writer = index % 2 === 0 ? A : B;
          const key = `k${index}`;

          return store.append(writer, deriveEntryId(writer, key), (seq) =>
            makeEntry({ writer, seq, clock: index + 1, idemKey: key }),
          );
        }),
      );
      await store.close();

      for (const writer of [A, B]) {
        const seqs = results
          .filter((result) => result.entry.writer === writer)
          .map((result) => result.entry.seq)
          .sort((a, b) => a - b);
        expect(seqs).toEqual(Array.from({ length: 25 }, (_, index) => index + 1));
      }
    });

    it("stores, lists, reads and removes snapshots", async () => {
      const store = await create();
      const entries = [...run(A, 1, 3), ...run(B, 1, 2)];
      const first = takeSnapshot({
        winner: null,
        entries: entries.slice(0, 2),
        rules: toyRules,
        takenBy: A,
        takenAt: "2026-03-01T00:00:00.000Z",
      });
      const second = takeSnapshot({
        winner: first,
        entries,
        rules: toyRules,
        takenBy: A,
        takenAt: "2026-03-02T00:00:00.000Z",
      });
      if (first === null || second === null) {
        throw new Error("Expected two snapshots.");
      }

      await store.writeSnapshot(second);
      await store.writeSnapshot(first);
      await store.writeSnapshot(first);

      expect(await store.listSnapshots()).toEqual([
        snapshotRef(first),
        snapshotRef(second),
      ]);
      expect(await store.readSnapshot(snapshotRef(second))).toEqual(second);

      await store.removeSnapshot(snapshotRef(first));
      expect(await store.listSnapshots()).toEqual([snapshotRef(second)]);
      // Snapshots do not show up as writers.
      expect(await store.listWriters()).toEqual([]);
    });
  });
}

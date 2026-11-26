import { type Entry, deriveEntryId } from "../../src/engine/entry.js";

export type EntryInit = Partial<Entry> & Pick<Entry, "writer" | "seq" | "clock">;

/** Build an entry for a test, filling in everything the test does not care about. */
export function makeEntry(init: EntryInit): Entry {
  const idemKey = init.idemKey ?? `${init.writer}:${init.seq}`;
  const base = init.base ?? null;

  return {
    id: init.id ?? deriveEntryId(init.writer, idemKey),
    parents: init.parents ?? (base === null ? [] : [base]),
    ts: init.ts ?? "2026-01-01T00:00:00.000Z",
    kind: init.kind ?? "set",
    target: init.target ?? "reg/0",
    base,
    tier: init.tier ?? "durable",
    private: init.private ?? false,
    idemKey,
    cause: init.cause ?? {},
    body: init.body ?? {},
    writer: init.writer,
    seq: init.seq,
    clock: init.clock,
  };
}

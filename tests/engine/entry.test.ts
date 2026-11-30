import { describe, expect, it } from "vitest";

import { canonicalJson } from "../../src/engine/canonical.js";
import { compareOrder, nextClock } from "../../src/engine/clock.js";
import {
  deriveEntryId,
  hostOf,
  parseEntry,
  prefixOf,
} from "../../src/engine/entry.js";
import { InvalidEntryError } from "../../src/util/errors.js";
import { makeEntry } from "../harness/builders.js";

const A = "sim:a@alpha";
const B = "sim:b@beta";

describe("canonical JSON", () => {
  it("preserves literal object keys from logged JSON", () => {
    const json = '{"nested":{"__proto__":"user value","a":1}}';
    expect(canonicalJson(JSON.parse(json))).toBe(json);
  });
});

describe("entry identity", () => {
  it("derives the same id for the same writer and idempotency key", () => {
    expect(deriveEntryId(A, "k1")).toBe(deriveEntryId(A, "k1"));
    expect(deriveEntryId(A, "k1")).not.toBe(deriveEntryId(A, "k2"));
    expect(deriveEntryId(A, "k1")).not.toBe(deriveEntryId(B, "k1"));
    expect(deriveEntryId(A, "k1")).toMatch(/^[0-9a-f]{20}$/);
  });

  it("does not let writer and key run together", () => {
    expect(deriveEntryId("a", "bc")).not.toBe(deriveEntryId("ab", "c"));
  });

  it("reads the host and target prefix", () => {
    expect(hostOf("daemon:sync:s1@tlaloc")).toBe("tlaloc");
    expect(hostOf("nohost")).toBe("");
    expect(prefixOf("ledger/cs_1/events")).toBe("ledger");
    expect(prefixOf("ledger")).toBe("ledger");
  });
});

describe("entry order", () => {
  it("orders by clock, then writer, then seq", () => {
    const keys = [
      { clock: 2, writer: A, seq: 1 },
      { clock: 1, writer: B, seq: 9 },
      { clock: 1, writer: A, seq: 2 },
      { clock: 1, writer: A, seq: 1 },
    ];

    expect(keys.sort(compareOrder)).toEqual([
      { clock: 1, writer: A, seq: 1 },
      { clock: 1, writer: A, seq: 2 },
      { clock: 1, writer: B, seq: 9 },
      { clock: 2, writer: A, seq: 1 },
    ]);
  });

  it("puts a new entry above its parents and the applied frontier", () => {
    expect(nextClock([], 0)).toBe(1);
    expect(nextClock([3, 7], 5)).toBe(8);
    // A new target has no parents but still lands above what is already folded.
    expect(nextClock([], 40)).toBe(41);
  });
});

describe("parseEntry", () => {
  const valid = makeEntry({ writer: A, seq: 3, clock: 7, body: { text: "hello" } });

  it("round-trips an entry through JSON", () => {
    expect(parseEntry(JSON.parse(JSON.stringify(valid)))).toEqual(valid);
  });

  it("accepts kinds and targets it has never heard of", () => {
    const open = makeEntry({ writer: A, seq: 1, clock: 1, kind: "brand_new", target: "zzz/1" });

    expect(parseEntry(open).kind).toBe("brand_new");
  });

  it.each([
    ["a non-object", "nope"],
    ["a missing writer", { ...valid, writer: "" }],
    ["a zero seq", { ...valid, seq: 0 }],
    ["a fractional clock", { ...valid, clock: 1.5 }],
    ["parents that are not ids", { ...valid, parents: [1] }],
    ["an unknown tier", { ...valid, tier: "forever" }],
    ["a non-boolean private flag", { ...valid, private: "no" }],
    ["a body that is not an object", { ...valid, body: [] }],
    ["an id that does not match writer and key", { ...valid, id: "0".repeat(20) }],
  ])("rejects %s", (_label, value) => {
    expect(() => parseEntry(value)).toThrow(InvalidEntryError);
  });
});

import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import type { Entry } from "../../src/engine/entry.js";
import { REBASE_KIND, REBASE_TARGET, fold } from "../../src/engine/fold/fold.js";
import {
  type RuleSet,
  RuleRegistry,
  fingerprintDump,
} from "../../src/engine/fold/rules.js";
import { Projection } from "../../src/engine/projection/projection.js";
import {
  countEntries,
  getEntry,
  listConflicts,
  listDocs,
  listFlags,
  listWriters,
  queryEntries,
} from "../../src/engine/projection/queries.js";
import { takeSnapshot } from "../../src/engine/takeSnapshot.js";
import { RuntimeError } from "../../src/util/errors.js";
import { makeEntry } from "../harness/builders.js";
import { randomLog, shuffled } from "../harness/randomLog.js";
import { toyRules } from "../harness/toyRules.js";

const A = "sim:a@alpha";
const B = "sim:b@beta";
const tempDirs: string[] = [];
const projections: Projection[] = [];

afterEach(async () => {
  projections.forEach((projection) => projection.close());
  projections.length = 0;
  await Promise.all(tempDirs.map((path) => rm(path, { recursive: true, force: true })));
  tempDirs.length = 0;
});

/** An in-memory projection that has done its first fold, over an empty log. */
function memory(rules = toyRules): Projection {
  const projection = new Projection({ path: ":memory:", rules });
  projections.push(projection);
  projection.rebuild([], null);

  return projection;
}

/** Entries in the order a fold applies them, which is the order they can be applied in place. */
function inFoldOrder(entries: Entry[]): Entry[] {
  return fold(entries, null, toyRules).ordered.map((item) => item.entry);
}

describe("projection apply", () => {
  it.each([31, 32, 33])("matches a pure fold when applied in order (seed %i)", (seed) => {
    const { entries } = randomLog(seed, 300);
    const projection = memory();

    for (const entry of inFoldOrder(entries)) {
      expect(projection.apply([entry])).toMatchObject({ applied: 1, dirty: false });
    }

    expect(fingerprintDump(projection.foldDump())).toBe(
      fold(entries, null, toyRules).store.fingerprint(),
    );
    expect(projection.frontier()).toBe(fold(entries, null, toyRules).frontier);
  });

  it.each([41, 42, 43])(
    "is identical whether built in place or rebuilt from the log (seed %i)",
    (seed) => {
      const { entries, prng } = randomLog(seed, 300);
      const incremental = memory();
      const ordered = inFoldOrder(entries);
      // Apply in a few batches, as catching up with segments does.
      for (let i = 0; i < ordered.length; i += 37) {
        incremental.apply(ordered.slice(i, i + 37));
      }

      const rebuilt = memory();
      rebuilt.rebuild(shuffled(entries, prng), null);

      expect(incremental.isDirty()).toBe(false);
      expect(rebuilt.dump()).toEqual(incremental.dump());
    },
  );

  it("matches a rebuild when an entry names itself as a parent", () => {
    const entry = makeEntry({ writer: A, seq: 1, clock: 1 });
    entry.parents = [entry.id];
    const projection = memory();
    projection.apply([entry]);
    expect(projection.foldDump()).toEqual(fold([entry], null, toyRules).store.dump());
  });

  it("skips entries it already has", () => {
    const projection = memory();
    const entry = makeEntry({ writer: A, seq: 1, clock: 1, body: { value: "a" } });

    expect(projection.apply([entry, entry]).applied).toBe(1);
    expect(projection.apply([entry])).toEqual({ applied: 0, changedDocs: [], dirty: false });
    expect(countEntries(projection)).toBe(1);
  });

  it("reports which documents changed", () => {
    const projection = memory();
    const first = makeEntry({ writer: A, seq: 1, clock: 1, target: "reg/0", body: { value: 1 } });
    const second = makeEntry({ writer: A, seq: 2, clock: 2, target: "list/3", body: { value: 2 } });

    expect(projection.apply([first, second]).changedDocs.sort()).toEqual(["list/3", "reg/0"]);
  });

  it("goes dirty when an entry orders below what is folded, and a rebuild fixes it", () => {
    const { entries } = randomLog(51, 60);
    const ordered = inFoldOrder(entries);
    const late = ordered[10] as Entry;
    const projection = memory();

    projection.apply(ordered.filter((entry) => entry !== late));
    expect(projection.isDirty()).toBe(false);

    const outcome = projection.apply([late]);
    expect(outcome).toMatchObject({ applied: 0, dirty: true });
    // Nothing more is applied in place until the rebuild.
    const next = makeEntry({ writer: A, seq: 999, clock: 9999 });
    expect(projection.apply([next])).toMatchObject({ applied: 0, dirty: true });

    projection.rebuild(entries, null);
    expect(projection.isDirty()).toBe(false);
    expect(fingerprintDump(projection.foldDump())).toBe(
      fold(entries, null, toyRules).store.fingerprint(),
    );
  });

  it("goes dirty when a rebase record moves an entry that is already folded", () => {
    const first = makeEntry({ writer: A, seq: 1, clock: 1, target: "list/0", body: { value: "a" } });
    const second = makeEntry({ writer: B, seq: 1, clock: 2, target: "list/0", body: { value: "b" } });
    const record = makeEntry({
      writer: A,
      seq: 2,
      clock: 10,
      target: REBASE_TARGET,
      kind: REBASE_KIND,
      body: { snapshotId: "snap", mapping: { [first.id]: 5 } },
    });
    const projection = memory();
    projection.apply([first, second]);

    expect(projection.apply([record]).dirty).toBe(true);
    projection.rebuild([first, second, record], null);

    // The rebased entry now applies after the other one.
    expect(projection.doc("list/0")).toEqual({ items: ["b", "a"] });
    expect(getEntry(projection, first.id)).toMatchObject({
      orderedClock: 5,
      entry: { clock: 1 },
    });
  });

  it("applies a rebase record in place when it only names entries not seen yet", () => {
    const record = makeEntry({
      writer: A,
      seq: 1,
      clock: 10,
      target: REBASE_TARGET,
      kind: REBASE_KIND,
      body: { snapshotId: "snap", mapping: { "not-here-yet": 12 } },
    });
    const projection = memory();

    expect(projection.apply([record])).toMatchObject({ applied: 1, dirty: false });
  });

  it("applies a straggler and its rebase record in place when they arrive together", () => {
    const other = makeEntry({ writer: A, seq: 1, clock: 10, target: "list/0", body: { value: "a" } });
    // Written at clock 2, below the frontier, and lifted to 12 by the record.
    const moved = makeEntry({ writer: B, seq: 1, clock: 2, target: "list/0", body: { value: "late" } });
    const record = makeEntry({
      writer: B,
      seq: 2,
      clock: 20,
      target: REBASE_TARGET,
      kind: REBASE_KIND,
      body: { snapshotId: "snap", mapping: { [moved.id]: 12 } },
    });
    const projection = memory();
    projection.apply([other]);

    expect(projection.apply([record, moved])).toMatchObject({ applied: 2, dirty: false });
    expect(projection.doc("list/0")).toEqual({ items: ["a", "late"] });
    expect(getEntry(projection, moved.id)?.orderedClock).toBe(12);

    const rebuilt = memory();
    rebuilt.rebuild([other, moved, record], null);
    expect(rebuilt.dump()).toEqual(projection.dump());
  });

  it("goes dirty when a straggler arrives without its rebase record", () => {
    const other = makeEntry({ writer: A, seq: 1, clock: 10, target: "list/0", body: { value: "a" } });
    const late = makeEntry({ writer: B, seq: 1, clock: 2, target: "list/0", body: { value: "late" } });
    const projection = memory();
    projection.apply([other]);

    expect(projection.apply([late])).toMatchObject({ applied: 0, dirty: true });
  });
});

describe("projection lifecycle", () => {
  async function fileFixture() {
    const dir = await mkdtemp(join(tmpdir(), "engzero-projection-"));
    tempDirs.push(dir);
    const path = join(dir, "state", "index.sqlite");
    const open = (rules = toyRules) => {
      const projection = new Projection({ path, rules });
      projections.push(projection);

      return projection;
    };

    return { dir, path, open };
  }

  it("starts dirty so the first use folds the log", () => {
    const projection = new Projection({ path: ":memory:", rules: toyRules });
    projections.push(projection);
    const entry = makeEntry({ writer: A, seq: 1, clock: 1 });

    expect(projection.isDirty()).toBe(true);
    // Nothing is applied in place until that first fold has happened.
    expect(projection.apply([entry])).toMatchObject({ applied: 0, dirty: true });
  });

  it("retries initialization after a schema error", () => {
    const schema = ["invalid SQL"];
    const rules = new RuleRegistry([{
      prefix: "test", version: "1", apply() {},
      tables: { schema, names: [], onDoc() {} },
    }]);
    const projection = new Projection({ path: ":memory:", rules });
    projections.push(projection);
    expect(() => projection.open()).toThrow();
    schema.length = 0;
    projection.open();
    expect(projection.isDirty()).toBe(true);
  });

  it("creates a private file and keeps state across reopen", async () => {
    const { path, open } = await fileFixture();
    const { entries } = randomLog(61, 40);
    const first = open();
    first.rebuild(entries, null);
    const dump = first.dump();
    first.close();

    expect((await stat(path)).mode & 0o777).toBe(0o600);
    const second = open();
    expect(second.isDirty()).toBe(false);
    expect(second.dump()).toEqual(dump);
  });

  it("throws away state folded under other rules", async () => {
    const { open } = await fileFixture();
    const first = open();
    first.rebuild(randomLog(62, 20).entries, null);
    first.close();

    const changed: RuleSet = { prefix: "reg", version: "2", apply: () => undefined };
    const second = open(new RuleRegistry([changed]));

    expect(second.isDirty()).toBe(true);
    expect(countEntries(second)).toBe(0);
  });

  it("lets two connections share one index", async () => {
    const { open } = await fileFixture();
    const one = open();
    const two = open();
    one.rebuild([], null);
    const entries = inFoldOrder(randomLog(63, 80).entries);

    entries.forEach((entry, index) => {
      (index % 2 === 0 ? one : two).apply([entry]);
    });

    expect(one.isDirty()).toBe(false);
    expect(countEntries(two)).toBe(80);
    expect(one.dump()).toEqual(two.dump());
    expect(fingerprintDump(one.foldDump())).toBe(
      fold(entries, null, toyRules).store.fingerprint(),
    );
  });

  it("remembers how far each segment was read", () => {
    const projection = memory();
    projection.rebuild([], null, [{ writer: A, seqStart: 1, nextOffset: 120, closed: false }]);
    projection.apply([], [{ writer: A, seqStart: 1, nextOffset: 300, closed: true }]);
    projection.setWriterStamps(new Map([[A, "17"]]));

    expect([...projection.segmentProgress().values()]).toEqual([
      { writer: A, seqStart: 1, nextOffset: 300, closed: true },
    ]);
    expect(projection.writerStamps().get(A)).toBe("17");
  });

  it("keeps the snapshot clock as the frontier with only a late entry pending", () => {
    const high = makeEntry({ writer: A, seq: 1, clock: 50 });
    const late = makeEntry({ writer: B, seq: 1, clock: 2 });
    const snapshot = takeSnapshot({
      winner: null, entries: [high], rules: toyRules, takenBy: A, takenAt: high.ts,
    });
    const projection = memory();
    projection.rebuild([late], snapshot);
    expect(projection.frontier()).toBe(fold([late], snapshot, toyRules).frontier);
  });

  it("resumes from a snapshot and keeps what it retains", () => {
    const { entries } = randomLog(64, 120);
    const ordered = inFoldOrder(entries);
    const snapshot = takeSnapshot({
      winner: null,
      entries: ordered.slice(0, 70),
      rules: toyRules,
      takenBy: A,
      takenAt: "2026-03-01T00:00:00.000Z",
    });
    const projection = memory();
    projection.rebuild(entries, snapshot);

    expect(projection.snapshotId()).toBe(snapshot?.id);
    expect(fingerprintDump(projection.foldDump())).toBe(
      fold(entries, null, toyRules).store.fingerprint(),
    );
    // History the snapshot covers is still queryable.
    expect(countEntries(projection)).toBe(120);
    expect(
      projection.get<{ n: number }>("SELECT COUNT(*) AS n FROM entries WHERE frozen = 1")?.n,
    ).toBe(70);
  });

  it("keeps tables a rule set adds in step with its documents", () => {
    const withTable: RuleSet = {
      prefix: "reg",
      version: "1",
      apply: (entry, ctx) => {
        ctx.store.putDoc(entry.target, { value: entry.body.value });
      },
      tables: {
        schema: ["CREATE TABLE IF NOT EXISTS reg_values(key TEXT PRIMARY KEY, value TEXT)"],
        names: ["reg_values"],
        onDoc: (sql, key, value) => {
          if (value === undefined) {
            sql.run("DELETE FROM reg_values WHERE key = ?", key);
          } else {
            sql.run(
              "INSERT OR REPLACE INTO reg_values(key, value) VALUES (?, ?)",
              key,
              String((value as { value: unknown }).value),
            );
          }
        },
      },
    };
    const rules = new RuleRegistry([withTable]);
    const entries = [
      makeEntry({ writer: A, seq: 1, clock: 1, target: "reg/x", body: { value: "one" } }),
      makeEntry({ writer: A, seq: 2, clock: 2, target: "reg/y", body: { value: "two" } }),
      makeEntry({ writer: A, seq: 3, clock: 3, target: "reg/x", body: { value: "three" } }),
    ];
    const incremental = memory(rules);
    incremental.rebuild([], null);
    incremental.apply(entries);
    const rebuilt = memory(rules);
    rebuilt.rebuild(entries, null);

    expect(incremental.all("SELECT * FROM reg_values ORDER BY key")).toEqual([
      { key: "reg/x", value: "three" },
      { key: "reg/y", value: "two" },
    ]);
    expect(rebuilt.dump()).toEqual(incremental.dump());
  });

  it("counts what doctor reports", () => {
    const projection = memory();
    const orphan = makeEntry({ writer: A, seq: 1, clock: 1, base: "missing" });
    const stray = makeEntry({ writer: A, seq: 2, clock: 2, target: "mystery/1" });
    projection.rebuild([orphan, stray], null);

    expect(projection.counters()).toMatchObject({
      entries: 2,
      writers: 1,
      flagged: 2,
      refolds: 2,
      "flag:unknown-parent": 1,
      "flag:unknown-prefix": 1,
    });
  });
});

describe("projection queries", () => {
  function seeded(): { projection: Projection; entries: Entry[] } {
    const entries: Entry[] = [];
    const add = (init: Parameters<typeof makeEntry>[0]) => {
      const entry = makeEntry(init);
      entries.push(entry);

      return entry;
    };
    let clock = 0;
    const next = () => (clock += 1);

    for (let i = 1; i <= 6; i += 1) {
      add({
        writer: A,
        seq: i,
        clock: next(),
        target: "list/cs_1",
        kind: i % 2 === 0 ? "decision" : "note",
        ts: `2026-02-0${i}T10:00:00.000Z`,
        body: { text: i === 4 ? "use the blue widget" : `plain note ${i}` },
        cause: i >= 5 ? { branch: "feature-x", pr: "8912", sha: "abc123" } : {},
      });
    }
    add({
      writer: B,
      seq: 1,
      clock: next(),
      target: "reg/cs_1",
      kind: "status_changed",
      ts: "2026-02-10T10:00:00.000Z",
      cause: { actionTs: "2026-01-15T00:00:00.000Z", branch: "feature-x", ticket: "ENG-7" },
      body: { value: "executing" },
    });
    add({
      writer: B,
      seq: 2,
      clock: next(),
      target: "mystery/zone",
      kind: "note",
      ts: "2026-02-11T10:00:00.000Z",
      private: true,
    });
    const projection = memory();
    projection.rebuild(entries, null);

    return { projection, entries };
  }

  const seqs = (page: ReturnType<typeof queryEntries>) =>
    page.entries.map((item) => `${item.entry.writer === A ? "a" : "b"}${item.entry.seq}`);

  it("filters by target, prefix, scope, kind and writer", () => {
    const { projection } = seeded();
    const q = (query: Partial<Parameters<typeof queryEntries>[1]>) =>
      seqs(queryEntries(projection, { limit: 50, ...query }));

    expect(q({ target: "reg/cs_1" })).toEqual(["b1"]);
    expect(q({ prefix: "list/" })).toEqual(["a1", "a2", "a3", "a4", "a5", "a6"]);
    expect(q({ scope: "mystery" })).toEqual(["b2"]);
    expect(q({ kinds: ["decision"] })).toEqual(["a2", "a4", "a6"]);
    expect(q({ excludeKinds: ["note", "decision"] })).toEqual(["b1"]);
    expect(q({ writer: B })).toEqual(["b1", "b2"]);
    expect(q({ host: "alpha", kinds: ["note"] })).toEqual(["a1", "a3", "a5"]);
    expect(q({ session: "b" })).toEqual(["b1", "b2"]);
    expect(q({ client: "nobody" })).toEqual([]);
  });

  it("filters by branch, pull request, commit and ticket across targets", () => {
    const { projection } = seeded();
    const q = (query: Partial<Parameters<typeof queryEntries>[1]>) =>
      seqs(queryEntries(projection, { limit: 50, ...query }));

    expect(q({ branch: "feature-x" })).toEqual(["a5", "a6", "b1"]);
    expect(q({ pr: "8912" })).toEqual(["a5", "a6"]);
    expect(q({ sha: "abc123" })).toEqual(["a5", "a6"]);
    expect(q({ ticket: "ENG-7" })).toEqual(["b1"]);
  });

  it("filters by action time, which may differ from write time", () => {
    const { projection } = seeded();
    const q = (query: Partial<Parameters<typeof queryEntries>[1]>) =>
      seqs(queryEntries(projection, { limit: 50, ...query }));

    expect(q({ since: "2026-02-05T00:00:00.000Z" })).toEqual(["a5", "a6", "b2"]);
    // b1 was written in February about something that happened in January.
    expect(q({ until: "2026-02-01T00:00:00.000Z" })).toEqual(["b1"]);
    expect(q({ since: "2026-02-02T00:00:00.000Z", until: "2026-02-04T00:00:00.000Z" })).toEqual([
      "a2",
      "a3",
    ]);
  });

  it("searches bodies, finds flagged entries, and can leave out private ones", () => {
    const { projection, entries } = seeded();
    const q = (query: Partial<Parameters<typeof queryEntries>[1]>) =>
      seqs(queryEntries(projection, { limit: 50, ...query }));

    expect(q({ text: "widget" })).toEqual(["a4"]);
    expect(q({ text: "plain AND note" })).toHaveLength(5);
    expect(q({ flagged: true })).toEqual(["b2"]);
    expect(q({ flagged: "unknown-prefix" })).toEqual(["b2"]);
    expect(q({ flagged: "something-else" })).toEqual([]);
    expect(q({ excludePrivate: true })).not.toContain("b2");
    expect(q({})).toHaveLength(entries.length);
  });

  it("returns the last N newest first and pages back through history", () => {
    const { projection } = seeded();
    const first = queryEntries(projection, { scope: "list", order: "desc", limit: 4 });
    const second = queryEntries(projection, {
      scope: "list",
      order: "desc",
      limit: 4,
      cursor: first.cursor ?? undefined,
    });

    expect(seqs(first)).toEqual(["a6", "a5", "a4", "a3"]);
    expect(first.cursor).not.toBeNull();
    expect(seqs(second)).toEqual(["a2", "a1"]);
    expect(second.cursor).toBeNull();
  });

  it("pages forward and reads everything after a known entry", () => {
    const { projection, entries } = seeded();
    const pages: string[][] = [];
    let cursor: string | undefined;
    do {
      const page = queryEntries(projection, { limit: 3, cursor });
      pages.push(seqs(page));
      cursor = page.cursor ?? undefined;
    } while (cursor !== undefined);

    expect(pages).toEqual([
      ["a1", "a2", "a3"],
      ["a4", "a5", "a6"],
      ["b1", "b2"],
    ]);
    expect(
      seqs(queryEntries(projection, { sinceEntry: (entries[4] as Entry).id, limit: 50 })),
    ).toEqual(["a6", "b1", "b2"]);
  });

  it("includes every Unicode suffix in a prefix range", () => {
    const prefix = "reg/";
    const target = prefix + String.fromCodePoint(0x10ffff) + "/leaf";
    const first = makeEntry({ writer: A, seq: 1, clock: 1, target });
    const second = makeEntry({ writer: B, seq: 1, clock: 1, target });
    const projection = memory();
    projection.rebuild([first, second], null);

    expect(queryEntries(projection, { prefix, limit: 5 }).entries).toHaveLength(2);
    expect(countEntries(projection, { prefix })).toBe(2);
    expect(listDocs(projection, prefix).map((row) => row.key)).toContain(target);
    expect(listConflicts(projection, { prefix })).toHaveLength(1);
  });

  it("rejects a missing since-entry anchor", () => {
    const { projection } = seeded();
    expect(() => queryEntries(projection, { sinceEntry: "missing", limit: 5 }))
      .toThrow(/unknown.*entry/i);
  });

  it("rejects a cursor it did not issue", () => {
    const { projection } = seeded();

    expect(() => queryEntries(projection, { limit: 5, cursor: "not-a-cursor" })).toThrow(
      RuntimeError,
    );
  });

  it("returns entries as written, with flags and the ordered clock", () => {
    const { projection, entries } = seeded();
    const stray = entries[entries.length - 1] as Entry;

    expect(getEntry(projection, stray.id)).toEqual({
      entry: stray,
      orderedClock: stray.clock,
      flags: ["unknown-prefix"],
    });
    expect(getEntry(projection, "missing")).toBeNull();
  });

  it("lists documents, conflicts, flags and writers", () => {
    const first = makeEntry({ writer: A, seq: 1, clock: 1, target: "reg/0", body: { value: "a" } });
    const clash = makeEntry({ writer: B, seq: 1, clock: 1, target: "reg/0", body: { value: "b" } });
    const projection = memory();
    projection.rebuild([first, clash], null);

    expect(listDocs(projection, "reg/")).toEqual([
      { key: "reg/0", value: { value: "b", by: clash.id } },
    ]);
    expect(listConflicts(projection, { openOnly: true })).toEqual([
      {
        entryId: clash.id,
        target: "reg/0",
        expectedBase: null,
        actualHead: first.id,
        resolvedBy: null,
      },
    ]);
    expect(listConflicts(projection, { prefix: "list/" })).toEqual([]);
    expect(listFlags(projection)).toEqual([]);
    expect(listWriters(projection)).toEqual([
      { writer: A, client: "sim", session: "a", host: "alpha", lastSeq: 1, lastSeen: first.ts },
      { writer: B, client: "sim", session: "b", host: "beta", lastSeq: 1, lastSeen: clash.ts },
    ]);
    expect(countEntries(projection, { target: "reg/0" })).toBe(2);
    expect(countEntries(projection, { scope: "reg" })).toBe(2);
    expect(countEntries(projection, { prefix: "list/" })).toBe(0);
  });
});

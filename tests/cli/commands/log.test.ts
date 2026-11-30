import { Readable } from "node:stream";

import { describe, expect, it } from "vitest";

import { formatChangeSet } from "../../../src/cli/commands/changeSet.js";
import { formatImportResult } from "../../../src/cli/commands/import.js";
import { formatEntryPage, toEmitInput, toEntryQuery } from "../../../src/cli/commands/log.js";
import {
  formatCompactResult,
  formatSyncResult,
  formatSyncStatus,
} from "../../../src/cli/commands/sync.js";
import { cliWriteOptions, pickString, readJsonStdin } from "../../../src/cli/runtime.js";
import type { ChangeSet } from "../../../src/consumers/ledger/ledgerTypes.js";
import { formatDoctorReport, looksShellDamaged } from "../../../src/runtime/doctor.js";
import { RuntimeError } from "../../../src/util/errors.js";
import { makeEntry } from "../../harness/builders.js";

describe("log query options", () => {
  it("maps options onto a query, oldest first by default", () => {
    expect(toEntryQuery({ limit: "50" })).toEqual({ limit: 50, order: "asc" });
    expect(
      toEntryQuery({
        limit: "10",
        changeSet: "cs_1",
        kind: ["note", "decision"],
        branch: "feature-x",
        pr: "8912",
        since: "2026-02-01T00:00:00.000Z",
        sinceEntry: "abc",
        text: "widget",
        flagged: "off-lifecycle",
        cursor: "c1",
      }),
    ).toEqual({
      limit: 10,
      order: "asc",
      scope: "ledger/cs_1",
      kinds: ["note", "decision"],
      branch: "feature-x",
      pr: "8912",
      since: "2026-02-01T00:00:00.000Z",
      sinceEntry: "abc",
      text: "widget",
      flagged: "off-lifecycle",
      cursor: "c1",
    });
  });

  it("reads --last newest first and lets it set the page size", () => {
    expect(toEntryQuery({ limit: "50", last: "5", flagged: true })).toEqual({
      limit: 5,
      order: "desc",
      flagged: true,
    });
  });

  it("prefers a change set over an explicit scope and rejects bad counts", () => {
    expect(toEntryQuery({ limit: "5", scope: "x/y", changeSet: "cs_1" }).scope).toBe("ledger/cs_1");
    expect(() => toEntryQuery({ limit: "many" })).toThrow(RuntimeError);
    expect(() => toEntryQuery({ limit: "5", last: "-1" })).toThrow(RuntimeError);
  });
});

describe("log formatters", () => {
  const entry = makeEntry({
    writer: "claude:s1@alpha",
    seq: 1,
    clock: 1,
    kind: "note",
    target: "ledger/cs_1/events",
    ts: "2026-02-02T00:00:00.000Z",
    cause: { actionTs: "2026-02-01T00:00:00.000Z" },
    body: { text: "first line\nsecond line" },
  });

  it("prints one tab-separated line per entry, with the action time and first line of text", () => {
    expect(
      formatEntryPage({ entries: [{ entry, orderedClock: 1, flags: ["unknown-kind"] }], cursor: "next" }),
    ).toBe(
      [
        `2026-02-01T00:00:00.000Z\t${entry.id}\tclaude:s1@alpha\tnote\tledger/cs_1/events\tfirst line  (flagged: unknown-kind)`,
        "More: --cursor next",
      ].join("\n"),
    );
    expect(formatEntryPage({ entries: [], cursor: null })).toBe("No entries found.");
    expect(JSON.parse(formatEntryPage({ entries: [], cursor: null }, { json: true }))).toEqual({
      entries: [],
      cursor: null,
    });
  });

  it("lists a page of events when the change set came from the event log", () => {
    const changeSet: ChangeSet = {
      id: "cs_1",
      projectId: "demo",
      title: "Title",
      goal: "Goal",
      source: "mcp",
      status: "executing",
      riskLevel: "low",
      createdAt: "2026-02-01T00:00:00.000Z",
      updatedAt: "2026-02-01T00:00:02.000Z",
      obsidianPath: "02-Change-Sets/2026-02/cs_1 - title.md",
      plan: [],
      filesChanged: [],
      memoryUpdates: [],
      links: { branch: "feature-x", pr: "8912" },
      testsRun: [],
      validationCount: 3,
      events: [
        {
          id: "e2",
          timestamp: "2026-02-01T00:00:02.000Z",
          type: "status_changed",
          message: "Status changed to executing",
          flags: ["off-lifecycle"],
        },
      ],
      eventCount: 2,
      eventsCursor: "older",
    };

    const lines = formatChangeSet(changeSet).split("\n");

    expect(lines).toContain("  validations: 3");
    expect(lines.slice(-7)).toEqual([
      "  events: 2",
      "  note: 02-Change-Sets/2026-02/cs_1 - title.md",
      "  links: branch=feature-x pr=8912",
      "",
      "Events (1 of 2)",
      "  2026-02-01T00:00:02.000Z [status_changed] Status changed to executing  (flagged: off-lifecycle)",
      "Older events: --cursor older",
    ]);
  });
});

describe("doctor and import reports", () => {
  it("formats a doctor report", () => {
    expect(
      formatDoctorReport({
        state: { type: "log", path: "/state" },
        writer: "cli:me@alpha",
        counters: {
          entries: 120,
          writers: 4,
          refolds: 2,
          flagged: 5,
          conflictsOpen: 1,
          "flag:off-lifecycle": 3,
          "flag:unknown-kind": 2,
        },
        unrecognizedKinds: [{ kind: "postmortem", count: 2 }],
        imports: [],
        warnings: ["1 open conflict(s): writes made without seeing the current head."],
      }),
    ).toBe(
      [
        "State: log at /state",
        "  writer: cli:me@alpha",
        "  entries: 120  writers: 4  index rebuilds: 2",
        "  flagged entries: 5 (off-lifecycle 3, unknown-kind 2)",
        "  open conflicts: 1",
        "  shell-damaged text: 0",
        "  unrecognized kinds: postmortem (2)",
        "warning: 1 open conflict(s): writes made without seeing the current head.",
      ].join("\n"),
    );
  });

  it("formats an import result, including what needs attention", () => {
    const text = formatImportResult({
      writer: "import:state-json@laptop",
      sourcePath: "/tmp/state.json",
      report: {
        source: { projects: 1, changeSets: 2, events: 9, validations: 1 },
        written: { entries: 14, lessons: 1, reconciled: 2 },
        projectsSkipped: ["demo"],
        orphanRoots: ["cs_b"],
        mismatches: [{ changeSetId: "cs_a", fields: ["plan"] }],
        changeSetIds: ["cs_a", "cs_b"],
      },
      notes: { written: 2, failed: [{ id: "cs_b", reason: "Vault not found: agent" }] },
    });

    expect(text).toBe(
      [
        "Imported /tmp/state.json as import:state-json@laptop",
        "  source: 1 projects, 2 change sets, 9 events, 1 validations",
        "  written: 14 entries (1 lessons, 2 added to match state)",
        "  notes: 2 written",
        "  projects already registered: demo",
        "  flagged orphan-root for review: cs_b",
        "  note not written for cs_b: Vault not found: agent",
        "  MISMATCH cs_a: plan",
      ].join("\n"),
    );
  });
});

describe("compaction and sync reports", () => {
  it("formats a compaction result", () => {
    expect(
      formatCompactResult({
        snapshot: { id: "abc", clock: 42, covered: 120, retained: 100 },
        prunedSegments: 7,
        removedSnapshots: 1,
      }),
    ).toBe(
      [
        "Snapshot abc at clock 42: 120 entries covered, 100 kept as history",
        "Segments deleted: 7",
        "Older snapshots removed: 1",
      ].join("\n"),
    );
  });

  it("formats a sync result and status", () => {
    expect(formatSyncResult({ entries: 1, refolded: false, damaged: 0, rebased: 0 })).toBe(
      "Synced: 1 new entry",
    );
    expect(formatSyncResult({ entries: 12, refolded: true, damaged: 2, rebased: 3 })).toBe(
      "Synced: 12 new entries, index refolded, 3 rebased above the snapshot, 2 unreadable line(s) skipped",
    );
    expect(
      formatSyncStatus({
        writers: [
          { writer: "claude:s1@alpha", seen: 40, applied: 40 },
          { writer: "claude:s2@beta", seen: 9, applied: 4 },
        ],
        snapshot: null,
        otherSnapshots: 1,
        conflictsOpen: 2,
      }),
    ).toBe(
      [
        "Snapshot: none",
        "Writers: 2 (1 behind)",
        "Open conflicts: 2",
        "Other snapshots not yet covered: 1",
        "  claude:s2@beta: applied 4 of 9",
      ].join("\n"),
    );
  });
});

describe("JSON on stdin", () => {
  it("reads one object and rejects anything else", async () => {
    await expect(readJsonStdin(Readable.from(['{"message": "a', ' \\"quoted\\" b"}']))).resolves.toEqual({
      message: 'a "quoted" b',
    });
    await expect(readJsonStdin(Readable.from([""]))).rejects.toThrow("stdin was empty");
    await expect(readJsonStdin(Readable.from(["{oops"]))).rejects.toThrow("could not be parsed");
    await expect(readJsonStdin(Readable.from(["[]"]))).rejects.toThrow("must be a JSON object");
  });

  it("prefers a value from stdin over the flag, and checks its type", () => {
    expect(pickString({ item: "from stdin" }, "item", "from flag")).toBe("from stdin");
    expect(pickString({}, "item", "from flag")).toBe("from flag");
    expect(pickString({ item: null }, "item", undefined)).toBeUndefined();
    expect(() => pickString({ item: 3 }, "item", undefined)).toThrow(RuntimeError);
  });

  it("records the write path and keeps the caller's cause and options", () => {
    expect(cliWriteOptions({}, {})).toEqual({ cause: { via: "cli" } });
    expect(
      cliWriteOptions(
        { idemKey: "k1", private: true, cause: { actionTs: "2026-01-01T00:00:00.000Z" } },
        { jsonStdin: true },
      ),
    ).toEqual({
      idemKey: "k1",
      private: true,
      cause: { actionTs: "2026-01-01T00:00:00.000Z", via: "cli-stdin" },
    });
  });

  it.each([
    { private: "true" }, { tier: 42 }, { parents: [null] }, { base: 3 },
    { idemKey: "" }, { idemKey: 4 }, { cause: [] },
  ])("rejects malformed optional write fields %j", (fields) => {
    expect(() => toEmitInput({ kind: "note", target: "notes/a", ...fields })).toThrow();
  });

  it("checks only what the engine needs of an entry given on stdin", () => {
    expect(
      toEmitInput({
        target: "anything/at/all",
        kind: "never_seen_before",
        body: { text: "hi" },
        base: null,
        parents: ["a", "b"],
        tier: "session",
        private: true,
        idemKey: "k",
        cause: { branch: "x" },
      }),
    ).toEqual({
      target: "anything/at/all",
      kind: "never_seen_before",
      body: { text: "hi" },
      base: null,
      parents: ["a", "b"],
      tier: "session",
      private: true,
      idemKey: "k",
      cause: { branch: "x", via: "cli-stdin" },
    });
    expect(() => toEmitInput({ kind: "note" })).toThrow('"target" must be a non-empty string');
    expect(() => toEmitInput({ target: "a/b", kind: "note", body: [] })).toThrow('"body" must be an object');
    expect(() => toEmitInput({ target: "a/b", kind: "note", tier: "forever" })).toThrow('"tier" must be one of');
  });
});

describe("looksShellDamaged", () => {
  it.each([
    ["a literal backslash-n", "line one\\nline two"],
    ["an unexpanded variable", "total was $TOTAL"],
    ["a braced variable", "see ${HOME}/x"],
    ["an unclosed double quote", 'he said "stop'],
    ["an unclosed backtick", "run `make"],
  ])("flags %s", (_label, text) => {
    expect(looksShellDamaged(text)).toBe(true);
  });

  it.each([
    ["plain prose with an apostrophe", "it's fine, don't worry"],
    ["a real newline", "line one\nline two"],
    ["balanced quotes and code", 'set "x" with `make`'],
    ["a price", "cost $5 and 10%"],
  ])("does not flag %s", (_label, text) => {
    expect(looksShellDamaged(text)).toBe(false);
  });
});

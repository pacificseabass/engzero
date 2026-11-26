import { describe, expect, it } from "vitest";

import { formatChangeSet } from "../../../src/cli/commands/changeSet.js";
import { formatImportResult } from "../../../src/cli/commands/import.js";
import { formatEntryPage, toEntryQuery } from "../../../src/cli/commands/log.js";
import type { ChangeSet } from "../../../src/consumers/ledger/ledgerTypes.js";
import { formatDoctorReport } from "../../../src/runtime/doctor.js";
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

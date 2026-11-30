import { describe, expect, it } from "vitest";

import { ledgerRules, projectRules } from "../../../src/consumers/ledger/ledgerRules.js";
import {
  type ChangeSetDoc,
  KNOWN_EVENT_KINDS,
  changeSetKey,
  ledgerTarget,
  parseLedgerTarget,
  projectTarget,
} from "../../../src/consumers/ledger/ledgerTypes.js";
import { isTerminal, suggest } from "../../../src/consumers/ledger/lifecycle.js";
import type { Entry } from "../../../src/engine/entry.js";
import { fold } from "../../../src/engine/fold/fold.js";
import { RuleRegistry } from "../../../src/engine/fold/rules.js";
import { Projection } from "../../../src/engine/projection/projection.js";
import { queryEntries } from "../../../src/engine/projection/queries.js";
import { type EntryInit, makeEntry } from "../../harness/builders.js";

const rules = new RuleRegistry([ledgerRules, projectRules]);
const A = "claude:s1@alpha";
const B = "daemon:sync:d1@beta";
const CS = "cs_20260201_abc123";

/** Builds a log one entry at a time, each written on top of its target's head. */
function logBuilder() {
  const entries: Entry[] = [];
  const heads = new Map<string, string>();
  const seqs = new Map<string, number>();
  let clock = 0;

  const add = (target: string, init: Partial<EntryInit> & { writer?: string } = {}) => {
    const writer = init.writer ?? A;
    const seq = (seqs.get(writer) ?? 0) + 1;
    seqs.set(writer, seq);
    clock += 1;
    const entry = makeEntry({
      ts: `2026-02-01T00:00:${String(clock).padStart(2, "0")}.000Z`,
      base: heads.get(target) ?? null,
      ...init,
      writer,
      seq,
      clock: init.clock ?? clock,
      target,
    });
    heads.set(target, entry.id);
    entries.push(entry);

    return entry;
  };

  return {
    entries,
    add,
    meta: (body: Record<string, unknown> = {}, init: Partial<EntryInit> = {}) =>
      add(ledgerTarget(CS, "meta"), {
        kind: "created",
        body: {
          projectId: "demo",
          title: "Ship it",
          goal: "Ship the thing",
          source: "cli",
          riskLevel: "low",
          obsidianPath: "02-Change-Sets/2026-02/x.md",
          ...body,
        },
        ...init,
      }),
    status: (status: unknown, init: Partial<EntryInit> = {}) =>
      add(ledgerTarget(CS, "status"), {
        kind: "status_changed",
        body: { status, text: `Status changed to ${String(status)}` },
        ...init,
      }),
    doc: () =>
      fold(entries, null, rules).store.getDoc(changeSetKey(CS)) as ChangeSetDoc | undefined,
    flags: () =>
      fold(entries, null, rules)
        .store.listFlags()
        .map((flag) => [flag.reason, flag.detail]),
    conflicts: () => fold(entries, null, rules).store.listConflicts(),
  };
}

describe("ledger targets", () => {
  it("builds and parses targets", () => {
    expect(ledgerTarget(CS, "events")).toBe(`ledger/${CS}/events`);
    expect(changeSetKey(CS)).toBe(`ledger/${CS}`);
    expect(projectTarget("demo")).toBe("project/demo");
    expect(parseLedgerTarget(`ledger/${CS}/status`)).toEqual({ changeSetId: CS, leaf: "status" });
    expect(parseLedgerTarget(`ledger/${CS}`)).toBeNull();
    expect(parseLedgerTarget(`ledger/${CS}/a/b`)).toBeNull();
    expect(parseLedgerTarget("lease/branch/x")).toBeNull();
  });
});

describe("lifecycle advice", () => {
  it("accepts the usual path", () => {
    expect(suggest("created", "planning")).toBe("ok");
    expect(suggest("planning", "executing")).toBe("ok");
    expect(suggest("failed", "planning")).toBe("ok");
  });

  it("lets any live status be closed or abandoned, and ignores a restated status", () => {
    expect(suggest("executing", "closed")).toBe("ok");
    expect(suggest("created", "abandoned")).toBe("ok");
    expect(suggest("planning", "planning")).toBe("ok");
    expect(isTerminal("closed")).toBe(true);
    expect(isTerminal("abandoned")).toBe(true);
    expect(isTerminal("deployed")).toBe(false);
  });

  it("marks skipped steps and unknown statuses as off the lifecycle", () => {
    expect(suggest("created", "executing")).toBe("off-lifecycle");
    expect(suggest("created", "deployed")).toBe("off-lifecycle");
    expect(suggest("planning", "blocked_on_review")).toBe("off-lifecycle");
    expect(suggest("blocked_on_review", "executing")).toBe("off-lifecycle");
    expect(suggest("constructor", "executing")).toBe("off-lifecycle");
  });
});

describe("ledger rules", () => {
  it("folds meta into the change set", () => {
    const log = logBuilder();
    const created = log.meta();

    expect(log.doc()).toEqual({
      id: CS,
      projectId: "demo",
      title: "Ship it",
      goal: "Ship the thing",
      source: "cli",
      status: "created",
      riskLevel: "low",
      createdAt: created.ts,
      updatedAt: created.ts,
      obsidianPath: "02-Change-Sets/2026-02/x.md",
      plan: [],
      filesChanged: [],
      memoryUpdates: [],
      links: {},
    });
    expect(log.flags()).toEqual([]);
  });

  it("follows status through the lifecycle without flags", () => {
    const log = logBuilder();
    log.meta();
    log.status("planning");
    const last = log.status("executing");

    expect(log.doc()).toMatchObject({ status: "executing", updatedAt: last.ts });
    expect(log.flags()).toEqual([]);
  });

  it("records and flags a daemon moving created straight to executing", () => {
    const log = logBuilder();
    log.meta();
    const jump = log.status("executing", { writer: B });

    // The transition takes effect. It is flagged, not swallowed.
    expect(log.doc()?.status).toBe("executing");
    expect(log.flags()).toEqual([["off-lifecycle", { from: "created", to: "executing" }]]);
    expect(fold(log.entries, null, rules).ordered.map((item) => item.entry.id)).toContain(jump.id);
  });

  it("accepts a status nobody has heard of and flags it", () => {
    const log = logBuilder();
    log.meta();
    log.status("blocked_on_review");

    expect(log.doc()?.status).toBe("blocked_on_review");
    expect(log.flags()).toEqual([
      ["off-lifecycle", { from: "created", to: "blocked_on_review" }],
    ]);
  });

  it("closes with a review summary and ignores later status changes", () => {
    const log = logBuilder();
    log.meta();
    const closed = log.add(ledgerTarget(CS, "status"), {
      kind: "closed",
      body: { status: "closed", text: "All done" },
    });
    log.status("planning");

    expect(log.doc()).toMatchObject({
      status: "closed",
      closedAt: closed.ts,
      reviewSummary: "All done",
    });
    expect(log.flags()).toEqual([["after-terminal", { from: "closed", to: "planning" }]]);
  });

  it("treats abandoned as terminal too", () => {
    const log = logBuilder();
    log.meta();
    log.status("abandoned");
    log.status("executing");

    expect(log.doc()?.status).toBe("abandoned");
    expect(log.flags()).toEqual([["after-terminal", { from: "abandoned", to: "executing" }]]);
  });

  it("flags a status entry with no status", () => {
    const log = logBuilder();
    log.meta();
    log.status(undefined);

    expect(log.doc()?.status).toBe("created");
    expect(log.flags()).toEqual([["invalid-status", undefined]]);
  });

  it("stores unknown kinds and lists them as unrecognized", () => {
    const log = logBuilder();
    log.meta();
    log.add(ledgerTarget(CS, "events"), { kind: "postmortem", body: { text: "What happened" } });
    log.add(ledgerTarget(CS, "events"), { kind: "decision", body: { text: "Use SQLite" } });

    expect(log.flags()).toEqual([["unknown-kind", { kind: "postmortem" }]]);
    expect(fold(log.entries, null, rules).ordered).toHaveLength(3);
  });

  it("knows every kind the PRD names", () => {
    for (const kind of [
      "note",
      "decision",
      "handoff",
      "hold",
      "release",
      "claim",
      "transfer",
      "lesson",
      "review_finding",
      "file_changed",
      "plan_updated",
      "status_changed",
      "validation_recorded",
    ]) {
      expect(KNOWN_EVENT_KINDS).toContain(kind);
    }
  });

  it("appends plan items and records each file once", () => {
    const log = logBuilder();
    log.meta();
    log.add(ledgerTarget(CS, "plan"), { kind: "plan_updated", body: { item: "Write tests" } });
    log.add(ledgerTarget(CS, "plan"), { kind: "plan_updated", body: { item: "Ship" } });
    log.add(ledgerTarget(CS, "files"), { kind: "file_changed", body: { path: "src/a.ts" } });
    log.add(ledgerTarget(CS, "files"), { kind: "file_changed", body: { path: "src/a.ts" } });
    log.add(ledgerTarget(CS, "files"), { kind: "file_changed", body: { path: "src/b.ts" } });

    expect(log.doc()).toMatchObject({
      plan: ["Write tests", "Ship"],
      filesChanged: ["src/a.ts", "src/b.ts"],
    });
  });

  it("does not treat concurrent appends as conflicts", () => {
    const log = logBuilder();
    log.meta();
    const target = ledgerTarget(CS, "events");
    log.add(target, { kind: "note", body: { text: "one" } });
    // Written by another machine that had not seen the first note.
    log.add(target, { kind: "note", writer: B, base: null, body: { text: "two" } });

    expect(log.conflicts()).toEqual([]);
  });

  it("keeps both values when two writers set status without seeing each other", () => {
    const log = logBuilder();
    log.meta();
    const first = log.status("planning");
    const second = log.status("failed", { writer: B, base: null });

    expect(log.doc()?.status).toBe("failed");
    expect(log.conflicts()).toEqual([
      {
        entryId: second.id,
        target: ledgerTarget(CS, "status"),
        expectedBase: null,
        actualHead: first.id,
        resolvedBy: null,
      },
    ]);
  });

  it("copies links from an event's cause on first sight and lets meta set them", () => {
    const log = logBuilder();
    log.meta();
    log.add(ledgerTarget(CS, "events"), {
      kind: "note",
      cause: { branch: "feature-x", pr: "8912" },
    });
    log.add(ledgerTarget(CS, "events"), {
      kind: "note",
      cause: { branch: "other-branch", ticket: "ENG-7" },
    });
    expect(log.doc()?.links).toEqual({ branch: "feature-x", pr: "8912", ticket: "ENG-7" });

    log.add(ledgerTarget(CS, "meta"), {
      kind: "meta_updated",
      body: { links: { branch: "renamed", worktree: "/work/tree" } },
    });
    expect(log.doc()?.links).toEqual({
      branch: "renamed",
      pr: "8912",
      ticket: "ENG-7",
      worktree: "/work/tree",
    });
  });

  it("uses the action time, not the write time, for timestamps", () => {
    const log = logBuilder();
    log.meta({}, { cause: { actionTs: "2025-12-01T00:00:00.000Z" } });
    log.add(ledgerTarget(CS, "status"), {
      kind: "closed",
      body: { status: "closed", reviewSummary: "Imported" },
      cause: { actionTs: "2025-12-05T00:00:00.000Z" },
    });

    expect(log.doc()).toMatchObject({
      createdAt: "2025-12-01T00:00:00.000Z",
      updatedAt: "2025-12-05T00:00:00.000Z",
      closedAt: "2025-12-05T00:00:00.000Z",
      reviewSummary: "Imported",
    });
  });

  it("flags an imported change set marked as an orphan root", () => {
    const log = logBuilder();
    log.meta({ orphanRoot: true });

    expect(log.flags()).toEqual([["orphan-root", undefined]]);
  });

  it("flags parts of a change set it does not know and targets that are not change sets", () => {
    const log = logBuilder();
    log.add(`ledger/${CS}/mystery`, { kind: "note" });
    log.add("ledger/too-short", { kind: "note" });

    expect(log.flags()).toEqual(
      expect.arrayContaining([
        ["unknown-target", { part: "mystery" }],
        ["unknown-target", undefined],
      ]),
    );
  });

  it("tolerates events that arrive before the change set's meta", () => {
    const log = logBuilder();
    const note = log.add(ledgerTarget(CS, "events"), { kind: "note", body: { text: "early" } });

    expect(log.doc()).toMatchObject({ id: CS, title: CS, status: "created", createdAt: note.ts });
  });

  it("mirrors change sets into a table that can be filtered", () => {
    const log = logBuilder();
    log.meta();
    log.status("planning");
    log.add(ledgerTarget(CS, "events"), { kind: "note", cause: { branch: "feature-x", pr: "42" } });
    const projection = new Projection({ path: ":memory:", rules });
    projection.rebuild(log.entries, null);

    expect(
      projection.all("SELECT id, project_id, status, risk, branch, pr FROM changesets"),
    ).toEqual([
      { id: CS, project_id: "demo", status: "planning", risk: "low", branch: "feature-x", pr: "42" },
    ]);
    projection.close();
  });
});

describe("ledger links in queries", () => {
  it("finds a change set's whole timeline by its branch or pull request", () => {
    const log = logBuilder();
    log.meta({ links: { branch: "feature-x", pr: "8912" } });
    log.status("planning");
    log.add(ledgerTarget(CS, "events"), { kind: "note", body: { text: "no cause of its own" } });
    // Another change set picks the branch up from one entry's cause, which
    // links all of it to the branch too. It has no pull request.
    log.add("ledger/cs_other/events", { kind: "note", cause: { branch: "feature-x" } });
    log.add("ledger/cs_other/events", { kind: "note" });
    const projection = new Projection({ path: ":memory:", rules });
    projection.rebuild(log.entries, null);
    const targets = (query: Parameters<typeof queryEntries>[1]) =>
      queryEntries(projection, query).entries.map((item) => item.entry.target);

    expect(targets({ pr: "8912", limit: 10 })).toEqual([
      ledgerTarget(CS, "meta"),
      ledgerTarget(CS, "status"),
      ledgerTarget(CS, "events"),
    ]);
    expect(targets({ branch: "feature-x", limit: 10 })).toHaveLength(5);
    expect(targets({ ticket: "ENG-7", limit: 10 })).toEqual([]);

    // A link that changes stops matching under its old value.
    log.add(ledgerTarget(CS, "meta"), { kind: "meta_updated", body: { links: { pr: "9000" } } });
    projection.rebuild(log.entries, null);
    expect(targets({ pr: "8912", limit: 10 })).toEqual([]);
    expect(targets({ pr: "9000", limit: 10 })).toHaveLength(4);
    projection.close();
  });
});

describe("project rules", () => {
  it("puts the manifest under the project's target", () => {
    const manifest = { projectId: "demo", name: "Demo", vaultNamespace: "agent" };
    const entry = makeEntry({
      writer: A,
      seq: 1,
      clock: 1,
      target: projectTarget("demo"),
      kind: "project_registered",
      body: { manifest },
    });

    expect(fold([entry], null, rules).store.getDoc("project/demo")).toEqual(manifest);
  });

  it("flags an entry with no manifest and records a second registration as a conflict", () => {
    const manifest = { projectId: "demo" };
    const first = makeEntry({
      writer: A,
      seq: 1,
      clock: 1,
      target: projectTarget("demo"),
      body: { manifest },
    });
    const second = makeEntry({
      writer: B,
      seq: 1,
      clock: 1,
      target: projectTarget("demo"),
      body: { manifest: { projectId: "demo", name: "Other" } },
    });
    const broken = makeEntry({ writer: A, seq: 2, clock: 2, target: projectTarget("x"), body: {} });
    const { store } = fold([first, second, broken], null, rules);

    expect(store.listConflicts().map((conflict) => conflict.entryId)).toEqual([second.id]);
    expect(store.listFlags()).toEqual([{ entryId: broken.id, reason: "invalid-manifest" }]);
  });
});

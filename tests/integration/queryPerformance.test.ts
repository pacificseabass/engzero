import { rm } from "node:fs/promises";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { changeSetKey } from "../../src/consumers/ledger/ledgerTypes.js";
import { FsSegmentStore } from "../../src/engine/segments/fsSegmentStore.js";
import { type Corpus, generateCorpus, writeCorpus } from "../helpers/corpus.js";
import { createLogFixture } from "../helpers/logFixture.js";

type Fixture = Awaited<ReturnType<typeof createLogFixture>>;

const BUDGET_MS = 50;
const RUNS = 5;

/** Median wall time of a few runs, so one slow tick on a busy machine does not fail the gate. */
async function timed<T>(run: () => Promise<T>): Promise<{ ms: number; value: T }> {
  const times: number[] = [];
  let value = await run();
  for (let i = 0; i < RUNS; i += 1) {
    const start = performance.now();
    value = await run();
    times.push(performance.now() - start);
  }
  times.sort((a, b) => a - b);

  return { ms: times[Math.floor(RUNS / 2)] as number, value };
}

/**
 * The PRD's M1 acceptance on query speed and payload size, against a corpus
 * the size of the month of use it measured. The real imported corpus is
 * checked by hand once; this keeps the same bar in CI.
 */
describe("queries at the scale of the evidence corpus", () => {
  let fixture: Fixture;
  let corpus: Corpus;

  beforeAll(async () => {
    fixture = await createLogFixture();
    corpus = generateCorpus();
    await writeCorpus(
      new FsSegmentStore({ root: fixture.paths.log, lockDir: fixture.paths.locks, host: "alpha" }),
      corpus,
    );
    await fixture.engine.sync();
  }, 60_000);

  afterAll(async () => {
    await fixture.cleanup();
    await rm(fixture.rootPath, { recursive: true, force: true });
  });

  it("folded the whole corpus", async () => {
    expect(await fixture.engine.count()).toBe(5206);
    expect(await fixture.changeSets.list()).toHaveLength(87);
    expect((await fixture.engine.counters()).writers).toBeGreaterThan(100);
  });

  it("returns 20 events for a long change set, not its whole history", async () => {
    const { ms, value } = await timed(() => fixture.changeSets.get(corpus.bigChangeSetId));
    const whole = await fixture.changeSets.get(corpus.bigChangeSetId, { all: true });
    const shown = Buffer.byteLength(JSON.stringify(value));
    const everything = Buffer.byteLength(JSON.stringify(whole));

    expect(value?.events).toHaveLength(20);
    expect(value?.eventCount).toBeGreaterThan(900);
    expect(value?.testsRun.length).toBeLessThanOrEqual(20);
    // What the old store returned for the same change set, every time.
    expect(everything).toBeGreaterThan(200 * 1024);
    expect(shown).toBeLessThan(everything / 15);
    expect(ms).toBeLessThan(BUDGET_MS);
  });

  it("keeps the median show payload under 10 KB", async () => {
    const sizes: number[] = [];
    for (const id of corpus.changeSetIds) {
      sizes.push(Buffer.byteLength(JSON.stringify(await fixture.changeSets.get(id))));
    }
    sizes.sort((a, b) => a - b);

    expect(sizes[Math.floor(sizes.length / 2)]).toBeLessThan(10 * 1024);
    // And no change set's payload grows with its history.
    expect(sizes[sizes.length - 1]).toBeLessThan(32 * 1024);
  });

  it.each([
    ["one change set, newest first", (c: Corpus) => ({ scope: changeSetKey(c.bigChangeSetId), order: "desc" as const })],
    ["a branch", () => ({ branch: "feature-7" })],
    ["a pull request", () => ({ pr: "8912" })],
    ["a commit", () => ({ sha: "sha00042" })],
    ["a machine", () => ({ host: "laptop", order: "desc" as const })],
    ["a session", () => ({ session: "s042" })],
    ["a kind", () => ({ kinds: ["decision"], order: "desc" as const })],
    ["a time range", () => ({ since: "2026-10-20T00:00:00.000Z", until: "2026-10-21T00:00:00.000Z" })],
    ["the last entries overall", () => ({ order: "desc" as const })],
    ["full text", () => ({ text: "rollback AND migration" })],
    ["flagged entries", () => ({ flagged: true })],
  ])("answers a query by %s within the budget", async (_label, build) => {
    const { ms, value } = await timed(() =>
      fixture.engine.query({ limit: 20, ...build(corpus) }),
    );

    expect(value.entries.length).toBeGreaterThan(0);
    expect(value.entries.length).toBeLessThanOrEqual(20);
    expect(ms).toBeLessThan(BUDGET_MS);
  });

  it("answers 'everything since this entry' within the budget", async () => {
    const anchor = corpus.entries[corpus.entries.length - 200]?.id as string;
    const { ms, value } = await timed(() =>
      fixture.engine.query({ sinceEntry: anchor, limit: 500 }),
    );

    expect(value.entries).toHaveLength(199);
    expect(ms).toBeLessThan(BUDGET_MS);
  });

  it("lists and filters change sets within the budget", async () => {
    const all = await timed(() => fixture.changeSets.list());
    const filtered = await timed(() => fixture.changeSets.list({ branch: "feature-7" }));

    expect(all.value).toHaveLength(87);
    expect(filtered.value.length).toBeGreaterThan(0);
    expect(all.ms).toBeLessThan(BUDGET_MS);
    expect(filtered.ms).toBeLessThan(BUDGET_MS);
  });

  it("rebuilds the index from the log to the same state", async () => {
    const before = await fixture.changeSets.get(corpus.bigChangeSetId);
    const start = performance.now();
    await fixture.engine.rebuild();
    const ms = performance.now() - start;

    expect(await fixture.changeSets.get(corpus.bigChangeSetId)).toEqual(before);
    expect(await fixture.engine.count()).toBe(5206);
    // Not part of the PRD's bar, but worth knowing if it ever stops being quick.
    expect(ms).toBeLessThan(5000);
  });
});

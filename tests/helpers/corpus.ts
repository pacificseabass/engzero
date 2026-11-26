import { ledgerTarget, projectTarget } from "../../src/consumers/ledger/ledgerTypes.js";
import type { Entry } from "../../src/engine/entry.js";
import type { SegmentStore } from "../../src/engine/segments/segmentStore.js";
import { makeEntry } from "../harness/builders.js";
import { createPrng } from "../harness/prng.js";

export type CorpusOptions = {
  seed?: number;
  projects?: number;
  changeSets?: number;
  entries?: number;
  hosts?: readonly string[];
  sessions?: number;
  /** Share of entries that go to the first change set, to make one very long timeline. */
  bigShare?: number;
};

export type Corpus = {
  entries: Entry[];
  changeSetIds: string[];
  /** The change set with the long timeline. */
  bigChangeSetId: string;
  writers: string[];
};

const KINDS = ["note", "note", "note", "decision", "handoff", "lesson", "review_finding"];
const WORDS = [
  "refactor", "runtime", "segment", "projection", "ledger", "snapshot", "rebase", "lease",
  "branch", "merge", "deploy", "rollback", "migration", "index", "vault", "timeline",
];

/**
 * A log shaped like the month of production use the PRD measured: by default
 * 6 projects, 87 change sets, 5,206 entries, 137 sessions on 3 machines, with
 * one change set holding a very long timeline.
 */
export function generateCorpus(options: CorpusOptions = {}): Corpus {
  const prng = createPrng(options.seed ?? 20261106);
  const projectCount = options.projects ?? 6;
  const changeSetCount = options.changeSets ?? 87;
  const total = options.entries ?? 5206;
  const hosts = options.hosts ?? ["beelink", "laptop", "tlaloc"];
  const sessionCount = options.sessions ?? 137;
  const bigShare = options.bigShare ?? 0.2;

  const writers = Array.from(
    { length: sessionCount },
    (_, index) => `claude:s${String(index).padStart(3, "0")}@${hosts[index % hosts.length]}`,
  );
  const seqs = new Map<string, number>();
  const heads = new Map<string, string>();
  const entries: Entry[] = [];
  let clock = 0;
  const startMs = Date.UTC(2026, 9, 6);

  const push = (target: string, kind: string, body: Entry["body"], cause: Entry["cause"] = {}) => {
    const writer = prng.pick(writers);
    const seq = (seqs.get(writer) ?? 0) + 1;
    seqs.set(writer, seq);
    clock += 1;
    const entry = makeEntry({
      writer,
      seq,
      clock,
      target,
      kind,
      base: heads.get(target) ?? null,
      // About a month of activity, one entry every eight minutes.
      ts: new Date(startMs + clock * 8 * 60_000).toISOString(),
      cause,
      body,
    });
    heads.set(target, entry.id);
    entries.push(entry);

    return entry;
  };

  const sentence = (words: number) =>
    Array.from({ length: words }, () => prng.pick(WORDS)).join(" ");

  for (let index = 0; index < projectCount; index += 1) {
    const projectId = `project-${index}`;
    push(projectTarget(projectId), "project_registered", {
      text: `Project registered: ${projectId}`,
      manifest: {
        projectId,
        name: projectId,
        memoryNamespace: projectId,
        vaultNamespace: "agent",
        repos: [],
        riskProfile: "medium",
        deploymentTargets: [],
        toolsAllowed: [],
      },
    });
  }

  const changeSetIds = Array.from(
    { length: changeSetCount },
    (_, index) => `cs_202610${String(6 + (index % 24)).padStart(2, "0")}_${String(index).padStart(6, "0")}`,
  );
  const links = changeSetIds.map((_, index) => ({
    branch: `feature-${index % 30}`,
    pr: String(8900 + (index % 40)),
    sha: `sha${String(index).padStart(5, "0")}`,
  }));
  changeSetIds.forEach((id, index) => {
    push(ledgerTarget(id, "meta"), "created", {
      text: `Change set created: ${sentence(5)}`,
      projectId: `project-${index % projectCount}`,
      title: sentence(4),
      goal: sentence(8),
      source: "cli",
      riskLevel: prng.pick(["low", "medium", "high"]),
      obsidianPath: `02-Change-Sets/2026-10/${id}.md`,
    });
  });

  const bigChangeSetId = changeSetIds[0] as string;
  while (entries.length < total) {
    const index = prng.chance(bigShare) ? 0 : prng.int(1, changeSetCount - 1);
    const id = changeSetIds[index] as string;
    const cause = prng.chance(0.6) ? links[index] : {};
    const roll = prng.next();
    if (roll < 0.04) {
      push(
        ledgerTarget(id, "status"),
        "status_changed",
        { text: "Status changed", status: prng.pick(["planning", "executing", "validating"]) },
        cause,
      );
    } else if (roll < 0.08) {
      push(
        ledgerTarget(id, "validations"),
        "validation_recorded",
        {
          text: "Validation recorded",
          kind: "test",
          verdict: prng.pick(["passed", "failed"]),
          summary: sentence(4),
        },
        cause,
      );
    } else if (roll < 0.12) {
      push(ledgerTarget(id, "plan"), "plan_updated", { text: "Plan item", item: sentence(5) }, cause);
    } else {
      // About the size of a real journal note.
      push(ledgerTarget(id, "events"), prng.pick(KINDS), { text: sentence(prng.int(12, 40)) }, cause);
    }
  }

  return { entries, changeSetIds, bigChangeSetId, writers };
}

/** Write a corpus as closed segments, a few entries per segment, as synced files arrive. */
export async function writeCorpus(store: SegmentStore, corpus: Corpus, perSegment = 25): Promise<void> {
  const byWriter = new Map<string, Entry[]>();
  for (const entry of corpus.entries) {
    byWriter.set(entry.writer, [...(byWriter.get(entry.writer) ?? []), entry]);
  }
  for (const [writer, entries] of byWriter) {
    for (let start = 0; start < entries.length; start += perSegment) {
      const chunk = entries.slice(start, start + perSegment);
      await store.write(writer, (chunk[0] as Entry).seq, chunk);
    }
  }
}

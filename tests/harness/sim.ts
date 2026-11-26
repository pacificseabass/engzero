import { compareOrder, nextClock } from "../../src/engine/clock.js";
import { type Entry, type WriterId, deriveEntryId } from "../../src/engine/entry.js";
import {
  type FoldResult,
  type OrderedEntry,
  REBASE_KIND,
  REBASE_TARGET,
  applyOrdered,
  fold,
  isRebaseEntry,
  orderEntries,
  readRebaseBody,
} from "../../src/engine/fold/fold.js";
import {
  MemoryFoldStore,
  type RuleRegistry,
} from "../../src/engine/fold/rules.js";
import { isPrunable } from "../../src/engine/prune.js";
import { findStragglers, planRebase } from "../../src/engine/rebase.js";
import {
  type Snapshot,
  archiveEntries,
  chooseSnapshot,
  dominates,
  isSubsumed,
  snapshotRef,
  subsumedIds,
} from "../../src/engine/snapshot.js";
import { takeSnapshot } from "../../src/engine/takeSnapshot.js";
import { MemorySegmentStore } from "../helpers/memorySegmentStore.js";
import { type Prng, createPrng } from "./prng.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const START_MS = Date.UTC(2026, 0, 1);
const MAX_SYNC_ROUNDS = 12;

/** What one simulated machine does on a day it is asked to write. */
export type SimAction = {
  target: string;
  kind: string;
  body: Record<string, unknown>;
};

export type SimOptions = {
  seed: number;
  rules: RuleRegistry;
  /** Picks the next write for a peer. */
  action: (prng: Prng, peerIndex: number) => SimAction;
  peers: number;
  days: number;
  /** Each peer snapshots and prunes every this many days, online or not. */
  cadenceDays: number;
  retentionDays: number;
  /** Offline windows last between 1 and this many days. */
  maxOfflineDays: number;
  /** Upper bound on writes per peer per day. */
  writesPerDay: number;
  /** When false, stragglers are never rebased. Used to show the divergence. */
  rebase: boolean;
};

export type SimResult = {
  /** Every peer's fold state equals the unpruned oracle's. */
  equal: boolean;
  oracleFingerprint: string;
  peerFingerprints: string[];
  /** Every peer adopted the same snapshot. */
  winnersAgree: boolean;
  stats: {
    entries: number;
    snapshotsTaken: number;
    pruned: number;
    /** Entries deleted without the adopted snapshot covering them. Must be 0. */
    unsafePrunes: number;
    rebaseRecords: number;
    /** Entries mapped more than once against the same snapshot. Must be 0. */
    duplicateRebases: number;
    /** Uncovered entries still ordered at or below the adopted snapshot. */
    stragglersLeft: number;
  };
};

type View = {
  winner: Snapshot | null;
  /** Raw entries plus what other snapshots retain. */
  entries: Entry[];
  result: FoldResult;
};

type Counters = {
  snapshotsTaken: number;
  pruned: number;
  unsafePrunes: number;
};

/** One machine: a segment store, the snapshots it holds, and what it has deleted. */
class Peer {
  readonly host: string;
  readonly writer: WriterId;
  readonly store = new MemorySegmentStore();
  /** Deletions travel with file sync, so they are remembered and passed on. */
  readonly deletedSegments = new Set<string>();
  readonly deletedSnapshots = new Set<string>();
  online = true;
  nextToggleDay = 0;

  private readonly raw = new Map<string, Entry>();
  private readonly snapshots = new Map<string, Snapshot>();
  private seq = 0;
  private cached: View | null = null;

  constructor(
    index: number,
    private readonly rules: RuleRegistry,
    private readonly log: Entry[],
    private readonly counters: Counters,
  ) {
    this.host = `host${index}`;
    this.writer = `sim:s${index}@${this.host}`;
  }

  view(): View {
    if (this.cached === null) {
      const winner = chooseSnapshot(this.snapshots.values(), this.rules.version);
      const entries = [
        ...this.raw.values(),
        ...archiveEntries(this.snapshots.values(), winner),
      ];
      this.cached = { winner, entries, result: fold(entries, winner, this.rules) };
    }

    return this.cached;
  }

  fingerprint(): string {
    return this.view().result.store.fingerprint();
  }

  segmentKeys(): string[] {
    return [...this.raw.values()].map((entry) => segmentKey(entry.writer, entry.seq));
  }

  hasSegment(key: string): boolean {
    return this.raw.has(key);
  }

  snapshotIds(): string[] {
    return [...this.snapshots.keys()];
  }

  hasSnapshot(id: string): boolean {
    return this.snapshots.has(id);
  }

  getSnapshot(id: string): Snapshot | undefined {
    return this.snapshots.get(id);
  }

  async write(action: SimAction, nowMs: number): Promise<Entry> {
    const { result } = this.view();
    const head = result.store.getHead(action.target);

    return this.emit({
      target: action.target,
      kind: action.kind,
      body: action.body,
      base: head?.entryId ?? null,
      parents: head === undefined ? [] : [head.entryId],
      clock: nextClock(head === undefined ? [] : [head.clock], result.frontier),
      nowMs,
    });
  }

  /** Raise the clocks of this machine's own stragglers. Returns true if it wrote a record. */
  async rebase(nowMs: number): Promise<boolean> {
    const { winner, entries, result } = this.view();
    if (winner === null) {
      return false;
    }
    const stragglers = findStragglers(entries, winner, this.host);
    if (stragglers.length === 0) {
      return false;
    }
    const plan = planRebase(winner, stragglers);
    await this.emit({
      target: REBASE_TARGET,
      kind: REBASE_KIND,
      body: plan.body,
      base: null,
      parents: [],
      clock: nextClock([plan.maxClock], result.frontier),
      idemKey: plan.idemKey,
      nowMs,
    });

    return true;
  }

  async snapshot(nowMs: number): Promise<boolean> {
    const { winner, entries } = this.view();
    const snapshot = takeSnapshot({
      winner,
      entries,
      rules: this.rules,
      takenBy: this.writer,
      takenAt: new Date(nowMs).toISOString(),
    });
    if (snapshot === null) {
      return false;
    }
    await this.receiveSnapshot(snapshot);
    this.counters.snapshotsTaken += 1;
    await this.housekeep();

    return true;
  }

  /** Delete raw entries the adopted snapshot covers and that have aged out. */
  async prune(nowMs: number, retentionMs: number): Promise<void> {
    const { winner } = this.view();
    for (const entry of [...this.raw.values()]) {
      if (!isPrunable(entry, winner, nowMs, retentionMs)) {
        continue;
      }
      // Checked against what the snapshot actually retains, independently of
      // the predicate above.
      if (winner === null || !subsumedIds(winner).has(entry.id)) {
        this.counters.unsafePrunes += 1;
      }
      const key = segmentKey(entry.writer, entry.seq);
      await this.dropSegment(key);
      this.deletedSegments.add(key);
      this.counters.pruned += 1;
    }
  }

  /** Delete snapshots the adopted one fully covers. */
  async housekeep(): Promise<void> {
    const { winner } = this.view();
    if (winner === null) {
      return;
    }
    for (const snapshot of [...this.snapshots.values()]) {
      if (snapshot !== winner && dominates(winner, snapshot)) {
        await this.dropSnapshot(snapshot.id);
        this.deletedSnapshots.add(snapshot.id);
      }
    }
  }

  async receiveSegment(entry: Entry): Promise<void> {
    await this.store.write(entry.writer, entry.seq, [entry]);
    this.raw.set(segmentKey(entry.writer, entry.seq), entry);
    this.cached = null;
  }

  async dropSegment(key: string): Promise<void> {
    const entry = this.raw.get(key);
    if (entry === undefined) {
      return;
    }
    await this.store.remove({ writer: entry.writer, seqStart: entry.seq, open: false });
    this.raw.delete(key);
    this.cached = null;
  }

  async receiveSnapshot(snapshot: Snapshot): Promise<void> {
    await this.store.writeSnapshot(snapshot);
    this.snapshots.set(snapshot.id, snapshot);
    this.cached = null;
  }

  async dropSnapshot(id: string): Promise<void> {
    const snapshot = this.snapshots.get(id);
    if (snapshot === undefined) {
      return;
    }
    await this.store.removeSnapshot(snapshotRef(snapshot));
    this.snapshots.delete(id);
    this.cached = null;
  }

  private async emit(input: {
    target: string;
    kind: string;
    body: Record<string, unknown>;
    base: string | null;
    parents: string[];
    clock: number;
    idemKey?: string;
    nowMs: number;
  }): Promise<Entry> {
    this.seq += 1;
    const idemKey = input.idemKey ?? `${this.writer}:${this.seq}`;
    const entry: Entry = {
      id: deriveEntryId(this.writer, idemKey),
      writer: this.writer,
      seq: this.seq,
      clock: input.clock,
      parents: input.parents,
      ts: new Date(input.nowMs).toISOString(),
      kind: input.kind,
      target: input.target,
      base: input.base,
      tier: "durable",
      private: false,
      idemKey,
      cause: {},
      body: input.body,
    };
    await this.receiveSegment(entry);
    this.log.push(entry);

    return entry;
  }
}

/**
 * Run a random timeline: peers write, drop offline, snapshot, prune, and
 * sync when they are both online. At the end every peer comes online, syncs
 * to quiescence, and is compared with a fold of the complete, unpruned log.
 */
export async function runSimulation(options: SimOptions): Promise<SimResult> {
  const prng = createPrng(options.seed);
  const log: Entry[] = [];
  const counters: Counters = { snapshotsTaken: 0, pruned: 0, unsafePrunes: 0 };
  const peers = Array.from(
    { length: options.peers },
    (_, index) => new Peer(index, options.rules, log, counters),
  );
  const retentionMs = options.retentionDays * DAY_MS;
  const offsets = peers.map(() => prng.int(0, options.cadenceDays - 1));
  let nowMs = START_MS;

  for (let day = 0; day < options.days; day += 1) {
    nowMs = START_MS + day * DAY_MS;

    peers.forEach((peer) => {
      if (day >= peer.nextToggleDay) {
        peer.online = day === 0 ? true : !peer.online;
        peer.nextToggleDay =
          day + (peer.online ? prng.int(1, 10) : prng.int(1, options.maxOfflineDays));
      }
    });

    for (const [index, peer] of peers.entries()) {
      const writes = prng.int(0, options.writesPerDay);
      for (let i = 0; i < writes; i += 1) {
        await peer.write(options.action(prng, index), nowMs);
      }
    }

    await converge(
      peers.filter((peer) => peer.online),
      nowMs,
      options.rebase,
    );

    for (const [index, peer] of peers.entries()) {
      if ((day + (offsets[index] as number)) % options.cadenceDays === 0) {
        await peer.snapshot(nowMs);
        await peer.prune(nowMs, retentionMs);
      }
    }
  }

  peers.forEach((peer) => {
    peer.online = true;
  });
  await converge(peers, nowMs, options.rebase);

  const winners = peers.map((peer) => peer.view().winner);
  const winner = winners[0] ?? null;
  const winnersAgree = winners.every((other) => other?.id === winner?.id);
  const oracle = foldWholeLog(log, winner, options.rules);
  const oracleFingerprint = oracle.fingerprint();
  const peerFingerprints = peers.map((peer) => peer.fingerprint());

  return {
    equal: peerFingerprints.every((fingerprint) => fingerprint === oracleFingerprint),
    oracleFingerprint,
    peerFingerprints,
    winnersAgree,
    stats: {
      entries: log.length,
      snapshotsTaken: counters.snapshotsTaken,
      pruned: counters.pruned,
      unsafePrunes: counters.unsafePrunes,
      rebaseRecords: log.filter(isRebaseEntry).length,
      duplicateRebases: countDuplicateRebases(log),
      stragglersLeft: countStragglers(log, winner),
    },
  };
}

/** Sync every pair until nothing moves, letting each peer rebase in between. */
async function converge(peers: Peer[], nowMs: number, rebase: boolean): Promise<void> {
  for (let round = 0; round < MAX_SYNC_ROUNDS; round += 1) {
    let changed = false;
    for (let i = 0; i < peers.length; i += 1) {
      for (let j = i + 1; j < peers.length; j += 1) {
        const a = peers[i] as Peer;
        const b = peers[j] as Peer;
        changed = (await replicate(a, b)) || changed;
        changed = (await replicate(b, a)) || changed;
      }
    }
    for (const peer of peers) {
      await peer.housekeep();
      if (rebase) {
        changed = (await peer.rebase(nowMs)) || changed;
      }
    }
    if (!changed) {
      return;
    }
  }
}

/**
 * Stand-in for file sync in one direction: new files are copied and
 * deletions are propagated.
 */
async function replicate(from: Peer, to: Peer): Promise<boolean> {
  let changed = false;

  for (const key of from.deletedSegments) {
    if (!to.deletedSegments.has(key)) {
      to.deletedSegments.add(key);
      await to.dropSegment(key);
      changed = true;
    }
  }
  for (const id of from.deletedSnapshots) {
    if (!to.deletedSnapshots.has(id)) {
      to.deletedSnapshots.add(id);
      await to.dropSnapshot(id);
      changed = true;
    }
  }

  for (const writer of await from.store.listWriters()) {
    for (const ref of await from.store.listSegments(writer)) {
      const key = segmentKey(ref.writer, ref.seqStart);
      if (to.hasSegment(key) || to.deletedSegments.has(key)) {
        continue;
      }
      for (const entry of (await from.store.read(ref)).entries) {
        await to.receiveSegment(entry);
      }
      changed = true;
    }
  }
  for (const ref of await from.store.listSnapshots()) {
    if (to.hasSnapshot(ref.id) || to.deletedSnapshots.has(ref.id)) {
      continue;
    }
    await to.receiveSnapshot(await from.store.readSnapshot(ref));
    changed = true;
  }

  return changed;
}

/**
 * The unpruned oracle: fold every entry ever written, from empty, in one
 * global order. Entries the adopted snapshot covers use the clock it froze
 * them at; the rest are ordered exactly as a peer orders them.
 *
 * A peer matches this only if its snapshot state really is the fold of what
 * it covers, no entry was lost to pruning, and nothing uncovered orders below
 * the snapshot. The last condition is what rebase exists to restore.
 */
export function foldWholeLog(
  log: readonly Entry[],
  winner: Snapshot | null,
  rules: RuleRegistry,
): MemoryFoldStore {
  const frozen = new Map(
    (winner?.entries ?? []).map((retained) => [retained.entry.id, retained.clock]),
  );
  const covered: OrderedEntry[] = [];
  const pending: Entry[] = [];
  for (const entry of log) {
    if (winner !== null && isSubsumed(winner, entry)) {
      covered.push({ entry, clock: frozen.get(entry.id) ?? entry.clock });
    } else {
      pending.push(entry);
    }
  }

  const all = [...covered, ...orderEntries(pending)].sort(
    (a, b) =>
      compareOrder(
        { clock: a.clock, writer: a.entry.writer, seq: a.entry.seq },
        { clock: b.clock, writer: b.entry.writer, seq: b.entry.seq },
      ),
  );
  const store = new MemoryFoldStore();
  applyOrdered(store, rules, all, () => false);

  return store;
}

function countStragglers(log: readonly Entry[], winner: Snapshot | null): number {
  if (winner === null) {
    return 0;
  }
  const pending = log.filter((entry) => !isSubsumed(winner, entry));

  return orderEntries(pending).filter((item) => item.clock <= winner.clock).length;
}

function countDuplicateRebases(log: readonly Entry[]): number {
  const seen = new Set<string>();
  let duplicates = 0;
  for (const entry of log) {
    if (!isRebaseEntry(entry)) {
      continue;
    }
    const body = readRebaseBody(entry);
    if (body === null) {
      continue;
    }
    for (const id of Object.keys(body.mapping)) {
      const key = `${body.snapshotId}\0${id}`;
      if (seen.has(key)) {
        duplicates += 1;
      }
      seen.add(key);
    }
  }

  return duplicates;
}

function segmentKey(writer: WriterId, seq: number): string {
  return `${writer}\0${seq}`;
}

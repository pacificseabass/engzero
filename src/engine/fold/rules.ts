import { canonicalJson, sha256Hex } from "../canonical.js";
import { prefixOf, type Entry } from "../entry.js";

/** The latest entry applied to a target, and the clock it was ordered at. */
export type Head = {
  entryId: string;
  clock: number;
};

/** An entry whose writer had not seen the head it was applied over. */
export type Conflict = {
  entryId: string;
  target: string;
  expectedBase: string | null;
  actualHead: string | null;
  resolvedBy: string | null;
};

/** Something a rule noticed about an entry. Entries are flagged, never refused. */
export type Flag = {
  entryId: string;
  reason: string;
  detail?: unknown;
};

/**
 * The state a fold reads and writes. The in-memory implementation backs the
 * pure fold; the SQLite projection implements the same interface, so
 * incremental apply and a full refold run the same step function.
 *
 * Documents are values. A rule must build a new object for `putDoc` instead of
 * mutating what `getDoc` returned.
 */
export interface FoldStore {
  getHead(target: string): Head | undefined;
  setHead(target: string, head: Head): void;
  getDoc(key: string): unknown;
  putDoc(key: string, value: unknown): void;
  deleteDoc(key: string): void;
  addConflict(conflict: Conflict): void;
  /** Mark every open conflict on `target` as resolved by `entryId`. */
  resolveConflicts(target: string, entryId: string): void;
  addFlag(flag: Flag): void;
}

export type ApplyContext = {
  store: FoldStore;
  /** The clock the entry is ordered at, after any rebase. */
  clock: number;
  /** Head of the entry's target before this entry. */
  head: Head | undefined;
  /** True when the writer's `base` is not the current head. */
  conflict: boolean;
  /** Record the conflict. Rules for append-only targets simply do not call it. */
  recordConflict(): void;
  flag(reason: string, detail?: unknown): void;
};

export type SqlValue = string | number | null;

/** The little of SQLite a rule set needs to keep its own tables. */
export type SqlRunner = {
  run(sql: string, ...params: SqlValue[]): void;
};

/**
 * Tables a rule set keeps in the SQLite projection, mirrored from its
 * documents so they can be filtered and indexed. They hold nothing the
 * documents do not: a refold clears them and replays every document.
 */
export type RuleTables = {
  /** Idempotent DDL (`CREATE TABLE IF NOT EXISTS ...`). */
  schema: readonly string[];
  /** Table names, cleared before a refold. */
  names: readonly string[];
  /** Mirror one document. `value` is undefined when it was deleted. */
  onDoc(sql: SqlRunner, key: string, value: unknown): void;
};

/** Fold semantics for every target under one prefix. */
export interface RuleSet {
  /** First path segment of the targets this rule set owns. */
  readonly prefix: string;
  /** Bump when `apply` changes meaning. A change forces a refold. */
  readonly version: string;
  apply(entry: Entry, ctx: ApplyContext): void;
  readonly tables?: RuleTables;
}

export const SYS_PREFIX = "sys";

/** Engine records (rebase) are consumed before ordering and fold to nothing. */
const sysRules: RuleSet = {
  prefix: SYS_PREFIX,
  version: "1",
  apply: () => undefined,
};

/** Targets nobody registered are stored and flagged, never refused. */
const unknownRules: RuleSet = {
  prefix: "",
  version: "1",
  apply: (entry, ctx) => {
    ctx.flag("unknown-prefix", { prefix: prefixOf(entry.target) });
  },
};

export class RuleRegistry {
  private readonly byPrefix = new Map<string, RuleSet>();

  /** Identifies the registered rules and their versions. */
  readonly version: string;

  constructor(rules: readonly RuleSet[]) {
    for (const rule of [sysRules, ...rules]) {
      if (this.byPrefix.has(rule.prefix)) {
        throw new Error(`Duplicate rule set for prefix "${rule.prefix}".`);
      }
      this.byPrefix.set(rule.prefix, rule);
    }

    this.version = [...this.byPrefix.values()]
      .map((rule) => `${rule.prefix}@${rule.version}`)
      .sort()
      .join(",");
  }

  for(target: string): RuleSet {
    return this.byPrefix.get(prefixOf(target)) ?? unknownRules;
  }

  list(): RuleSet[] {
    return [...this.byPrefix.values()];
  }
}

/**
 * Apply one entry. This is the only place fold state changes, whether the
 * caller is a full fold, an incremental apply, or a snapshot.
 */
export function applyEntry(
  store: FoldStore,
  rules: RuleRegistry,
  entry: Entry,
  clock: number,
): void {
  const head = store.getHead(entry.target);
  const actualHead = head?.entryId ?? null;
  const conflict = actualHead !== entry.base;

  rules.for(entry.target).apply(entry, {
    store,
    clock,
    head,
    conflict,
    recordConflict: () => {
      store.addConflict({
        entryId: entry.id,
        target: entry.target,
        expectedBase: entry.base,
        actualHead,
        resolvedBy: null,
      });
    },
    flag: (reason, detail) => {
      store.addFlag(
        detail === undefined
          ? { entryId: entry.id, reason }
          : { entryId: entry.id, reason, detail },
      );
    },
  });

  if (!conflict) {
    // A write made on top of the current head has seen whatever was in
    // dispute, so it settles the open conflicts on this target.
    store.resolveConflicts(entry.target, entry.id);
  }

  store.setHead(entry.target, { entryId: entry.id, clock });
}

/** Serialized fold state: what a snapshot carries and what tests compare. */
export type FoldDump = {
  heads: Array<[target: string, entryId: string, clock: number]>;
  docs: Array<[key: string, value: unknown]>;
  conflicts: Conflict[];
  flags: Flag[];
};

export function emptyFoldDump(): FoldDump {
  return { heads: [], docs: [], conflicts: [], flags: [] };
}

export class MemoryFoldStore implements FoldStore {
  private readonly heads = new Map<string, Head>();
  private readonly docs = new Map<string, unknown>();
  private readonly conflicts = new Map<string, Conflict>();
  private readonly openConflicts = new Map<string, Set<string>>();
  private readonly flags = new Map<string, Flag>();

  static from(dump: FoldDump): MemoryFoldStore {
    const store = new MemoryFoldStore();
    for (const [target, entryId, clock] of dump.heads) {
      store.heads.set(target, { entryId, clock });
    }
    for (const [key, value] of dump.docs) {
      store.docs.set(key, value);
    }
    for (const conflict of dump.conflicts) {
      store.addConflict({ ...conflict });
    }
    for (const flag of dump.flags) {
      store.addFlag({ ...flag });
    }

    return store;
  }

  getHead(target: string): Head | undefined {
    return this.heads.get(target);
  }

  setHead(target: string, head: Head): void {
    this.heads.set(target, head);
  }

  getDoc(key: string): unknown {
    return this.docs.get(key);
  }

  putDoc(key: string, value: unknown): void {
    this.docs.set(key, value);
  }

  deleteDoc(key: string): void {
    this.docs.delete(key);
  }

  addConflict(conflict: Conflict): void {
    this.conflicts.set(conflict.entryId, conflict);
    if (conflict.resolvedBy === null) {
      const open = this.openConflicts.get(conflict.target) ?? new Set<string>();
      open.add(conflict.entryId);
      this.openConflicts.set(conflict.target, open);
    }
  }

  resolveConflicts(target: string, entryId: string): void {
    const open = this.openConflicts.get(target);
    if (open === undefined) {
      return;
    }
    for (const id of open) {
      const conflict = this.conflicts.get(id);
      if (conflict !== undefined) {
        this.conflicts.set(id, { ...conflict, resolvedBy: entryId });
      }
    }
    this.openConflicts.delete(target);
  }

  addFlag(flag: Flag): void {
    this.flags.set(`${flag.entryId}\0${flag.reason}`, flag);
  }

  listConflicts(): Conflict[] {
    return [...this.conflicts.values()];
  }

  listFlags(): Flag[] {
    return [...this.flags.values()];
  }

  dump(): FoldDump {
    return {
      heads: [...this.heads.entries()]
        .map(([target, head]): [string, string, number] => [
          target,
          head.entryId,
          head.clock,
        ])
        .sort(byFirst),
      docs: [...this.docs.entries()]
        .map(([key, value]): [string, unknown] => [key, value])
        .sort(byFirst),
      conflicts: [...this.conflicts.values()].sort((a, b) =>
        compareText(a.entryId, b.entryId),
      ),
      flags: [...this.flags.values()].sort(
        (a, b) =>
          compareText(a.entryId, b.entryId) || compareText(a.reason, b.reason),
      ),
    };
  }

  /** Hash of the canonical dump. Equal state gives an equal fingerprint. */
  fingerprint(): string {
    return fingerprintDump(this.dump());
  }
}

export function fingerprintDump(dump: FoldDump): string {
  return sha256Hex(canonicalJson(dump));
}

function byFirst(a: readonly [string, ...unknown[]], b: readonly [string, ...unknown[]]): number {
  return compareText(a[0], b[0]);
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

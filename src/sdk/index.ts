import { loadConfig } from "../config/loadConfig.js";
import { LEDGER_PREFIX } from "../consumers/ledger/ledgerTypes.js";
import type {
  ChangeSetOperations,
  ProjectOperationsApi,
} from "../consumers/ledger/operations.js";
import { revertLedgerEntry } from "../consumers/ledger/revert.js";
import type { LeaseState } from "../consumers/lease/leaseRules.js";
import type { LeaseOutcome, LeaseService, LiveLease } from "../consumers/lease/leaseService.js";
import type {
  CompactResult,
  EmitInput,
  EmitResult,
  Engine,
  EngineChange,
  SyncResult,
  SyncStatus,
} from "../engine/engine.js";
import { type Entry, prefixOf } from "../engine/entry.js";
import type { Head } from "../engine/fold/rules.js";
import { scopeOf } from "../engine/projection/projection.js";
import { Syncer } from "../engine/sync/syncer.js";
import type { EntryPage, EntryQuery, ProjectedEntry } from "../engine/projection/queries.js";
import {
  type Runtime,
  createRuntime,
  logStatePaths,
  retentionMs,
} from "../runtime/createRuntime.js";
import { ConfigError, RuntimeError } from "../util/errors.js";

export type OpenOptions = {
  /** Config file to load. Defaults to `ENGZERO_CONFIG`, then the standard location. */
  configPath?: string;
  /** Which program is writing, for example `claude` or `daemon:sync`. */
  client?: string;
  /**
   * The session writing. Every process that passes the same session writes as
   * one writer, so a retry with the same idempotency key is recognized.
   */
  session?: string;
  host?: string;
  env?: NodeJS.ProcessEnv;
  /** How often `subscribe` looks for changes made by other processes. */
  pollMs?: number;
};

/** What changed, as a subscriber sees it. */
export type SubscriptionEvent = {
  source: EngineChange["source"];
  /** New entries under the subscribed prefix, in the order they were applied. */
  entries: Entry[];
};

export type ReadResult<T> = {
  /** The latest entry applied to the target, if any. */
  head: Head | null;
  /** The folded state for the target, or for the record it belongs to. */
  state: T | undefined;
};

export type Engzero = {
  /** The writer id this handle writes as. */
  readonly writer: string;
  /**
   * Append an entry. The log never rejects: what the rules make of the entry
   * comes back as flags and a conflict.
   */
  emit(input: EmitInput): Promise<EmitResult>;
  /** Page through entries with filters. */
  query(query: EntryQuery): Promise<EntryPage>;
  /** Current state and head of a target. */
  read<T = unknown>(target: string): Promise<ReadResult<T>>;
  /** A target's entries, newest first. */
  history(target: string, options?: { limit?: number; cursor?: string }): Promise<EntryPage>;
  entry(id: string): Promise<ProjectedEntry | null>;
  /**
   * Be called when entries under `prefix` are applied, whether they were
   * written here, by another process, or arrived by sync. Returns a function
   * that unsubscribes. A handler may read from this handle. An emit waits
   * for async handlers and propagates their failures after the entry is stored.
   */
  subscribe(filter: { prefix?: string }, handler: (event: SubscriptionEvent) => void): () => void;
  /**
   * Claim a named resource, such as `branch/feature-x` or `cs/<id>`. If
   * someone else holds it, the result says who. A lease this handle holds is
   * renewed on a timer until it is released or the handle is closed.
   */
  claim(resource: string, options?: { ttlMs?: number }): Promise<LeaseOutcome>;
  heartbeat(resource: string): Promise<LeaseOutcome>;
  release(resource: string): Promise<LeaseOutcome>;
  /** Hand a held lease to another writer. */
  transfer(resource: string, to: string): Promise<LeaseOutcome>;
  /** Every live lease: who holds what, and when it last heartbeated. */
  who(): Promise<LiveLease[]>;
  lease(resource: string): Promise<LeaseState | null>;
  /** Undo an entry by writing one that compensates for it. */
  revert(entryId: string, options?: Pick<EmitInput, "idemKey" | "cause">): Promise<EmitResult>;
  /** Fold in segments from other processes and machines. */
  sync(): Promise<SyncResult>;
  /**
   * Take a snapshot and delete the raw segments it covers once they are older
   * than the retention window. Durable history stays readable.
   */
  compact(options?: { retentionDays?: number; keepSegments?: boolean }): Promise<CompactResult>;
  /** How far this machine's index is behind the log directory. */
  status(): Promise<SyncStatus>;
  /**
   * Keep in step with the log directory until the returned function is
   * called: fold in what arrives by file sync as it arrives, and close
   * segments left open by processes that are gone.
   */
  watch(options?: {
    intervalMs?: number;
    onSync?: (result: SyncResult) => void;
    onError?: (error: unknown) => void;
  }): () => Promise<void>;
  /** Throw the SQLite index away and fold the whole log again. Returns the counters. */
  rebuildIndex(): Promise<Record<string, number>>;
  changeSets: ChangeSetOperations;
  projects: ProjectOperationsApi;
  /** Close the writer's segment so other machines can read it. Call before exiting. */
  close(): Promise<void>;
};

const DEFAULT_POLL_MS = 1000;
const DEFAULT_HISTORY_LIMIT = 20;

/**
 * Open engzero as a library. This is the primary write path: structured
 * values go in as values, with no shell quoting in between.
 *
 * ```ts
 * const ez = await openEngzero({ client: "daemon:sync", session: "nightly" });
 * await ez.changeSets.appendEvent(id, { type: "note", message: "pushed" });
 * await ez.close();
 * ```
 */
export async function openEngzero(options: OpenOptions = {}): Promise<Engzero> {
  const config = await loadConfig({ path: options.configPath, env: options.env });
  const runtime = createRuntime(config, {
    writer: {
      client: options.client,
      session: options.session,
      host: options.host,
      env: options.env,
    },
  });

  return wrapRuntime(runtime, options.pollMs ?? DEFAULT_POLL_MS);
}

/** The SDK surface over an already assembled runtime. */
export function wrapRuntime(runtime: Runtime, pollMs = DEFAULT_POLL_MS): Engzero {
  const engine = (): Engine => {
    if (runtime.engine === undefined) {
      throw new ConfigError(
        'This needs the event log. Set state.type to "log" in the config and import the ' +
          "existing file with `engzero import state-json`.",
        "needs-event-log",
      );
    }

    return runtime.engine;
  };

  const leases = (): LeaseService => {
    engine();

    return runtime.leases as LeaseService;
  };

  const subscribers = new Set<() => void>();
  const watchers = new Set<Syncer>();
  let poller: Syncer | null = null;
  const stopWatcher = async (watcher: Syncer) => {
    await watcher.stop();
    watchers.delete(watcher);
  };
  const stopPolling = () => {
    if (poller !== null) {
      void stopWatcher(poller);
    }
    poller = null;
  };

  return {
    get writer() {
      return engine().writer;
    },
    emit: (input) => engine().emit(input),
    query: (query) => engine().query(query),
    read: async <T>(target: string) => {
      const head = (await engine().head(target)) ?? null;
      const state =
        (await engine().doc<T>(target)) ?? (await engine().doc<T>(scopeOf(target)));

      return { head, state };
    },
    history: (target, historyOptions = {}) =>
      engine().query({
        target,
        order: "desc",
        limit: historyOptions.limit ?? DEFAULT_HISTORY_LIMIT,
        cursor: historyOptions.cursor,
      }),
    entry: (id) => engine().entry(id),
    subscribe: (filter, handler) => {
      const prefix = filter.prefix ?? "";
      const stop = engine().onChange((change) => {
        const entries = change.entries.filter((entry) => entry.target.startsWith(prefix));
        if (entries.length > 0) {
          return handler({ source: change.source, entries });
        }
      });
      const unsubscribe = () => {
        stop();
        subscribers.delete(unsubscribe);
        if (subscribers.size === 0) {
          stopPolling();
        }
      };
      subscribers.add(unsubscribe);

      // Writes by other processes do not pass through this engine, so they
      // are looked for on a timer while anyone is listening.
      if (poller === null) {
        poller = new Syncer(engine(), { intervalMs: pollMs, idleCloseMs: 0 });
        watchers.add(poller);
        poller.start();
      }

      return unsubscribe;
    },
    claim: (resource, claimOptions) => leases().claim(resource, claimOptions),
    heartbeat: (resource) => leases().heartbeat(resource),
    release: (resource) => leases().release(resource),
    transfer: (resource, to) => leases().transfer(resource, to),
    who: () => leases().who(),
    lease: (resource) => leases().get(resource),
    revert: async (entryId, revertOptions = {}) => {
      const found = await engine().entry(entryId);
      if (found === null) {
        throw new RuntimeError(`Entry not found: ${entryId}`, "entry-not-found");
      }
      if (prefixOf(found.entry.target) === LEDGER_PREFIX) {
        return revertLedgerEntry(engine(), found.entry, revertOptions);
      }

      // No rule set knows how to undo this. Record the reversal beside it.
      return engine().emit({
        target: found.entry.target,
        kind: "revert",
        base: found.entry.id,
        body: { text: `Reverted ${found.entry.kind} ${entryId}`, reverts: entryId },
        ...revertOptions,
      });
    },
    sync: () => engine().sync(),
    compact: (compactOptions = {}) =>
      engine().compact({
        retentionMs:
          compactOptions.retentionDays === undefined
            ? retentionMs(runtime.config.state.compaction)
            : compactOptions.retentionDays * 24 * 60 * 60 * 1000,
        keepSegments: compactOptions.keepSegments,
      }),
    status: () => engine().status(),
    watch: (watchOptions = {}) => {
      const syncer = new Syncer(engine(), {
        ...watchOptions,
        keepAlive: true,
        watchDir: logStatePaths(runtime.config.state.path).log,
      });
      watchers.add(syncer);
      syncer.start();

      return () => stopWatcher(syncer);
    },
    rebuildIndex: async () => {
      await engine().rebuild();

      return engine().counters();
    },
    changeSets: runtime.changeSets,
    projects: runtime.projects,
    close: async () => {
      for (const unsubscribe of [...subscribers]) {
        unsubscribe();
      }
      stopPolling();
      await Promise.all([...watchers].map((syncer) => syncer.stop()));
      watchers.clear();
      await runtime.close();
    },
  };
}

export type {
  ChangeSet,
  ChangeSetEvent,
  ChangeSetLinks,
  ChangeSetSummary,
  ValidationRecord,
} from "../consumers/ledger/ledgerTypes.js";
export type {
  ChangeSetFilter,
  ChangeSetOperations,
  CreateChangeSetInput,
  EventPage,
  NewEvent,
  NewValidation,
  ProjectOperationsApi,
  ShowOptions,
  WriteOptions,
} from "../consumers/ledger/operations.js";
export type { LeaseState } from "../consumers/lease/leaseRules.js";
export type { LeaseOutcome, LiveLease } from "../consumers/lease/leaseService.js";
export type {
  CompactResult,
  EmitInput,
  EmitResult,
  SyncResult,
  SyncStatus,
} from "../engine/engine.js";
export type { Cause, Entry, EntryBody, Tier, WriterId } from "../engine/entry.js";
export type { Conflict, Flag, Head } from "../engine/fold/rules.js";
export type { EntryPage, EntryQuery, ProjectedEntry } from "../engine/projection/queries.js";
export type { InitProjectInput, ProjectManifest } from "../projects/projectTypes.js";

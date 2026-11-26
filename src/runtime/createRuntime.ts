import { join } from "node:path";

import { ChangeSetService as JsonChangeSetService } from "../changeSets/changeSetService.js";
import { LegacyChangeSetOperations } from "../changeSets/legacyChangeSetOperations.js";
import type { AgentRuntimeConfig, CompactionConfig } from "../config/configSchema.js";
import { loadConfig, type LoadConfigOptions } from "../config/loadConfig.js";
import { ChangeSetService } from "../consumers/ledger/changeSetService.js";
import { LedgerNotes } from "../consumers/ledger/ledgerNotes.js";
import { ledgerRules, projectRules } from "../consumers/ledger/ledgerRules.js";
import type {
  ChangeSetOperations,
  ProjectOperationsApi,
} from "../consumers/ledger/operations.js";
import { LogProjectOperations } from "../consumers/ledger/projectOperations.js";
import { leaseRules } from "../consumers/lease/leaseRules.js";
import { LeaseService } from "../consumers/lease/leaseService.js";
import { Engine, type EngineOptions } from "../engine/engine.js";
import { RuleRegistry } from "../engine/fold/rules.js";
import { FsSegmentStore } from "../engine/segments/fsSegmentStore.js";
import {
  type ResolveWriterOptions,
  type WriterIdentity,
  resolveWriterIdentity,
} from "../engine/writer.js";
import { ProjectOperations } from "../projects/projectOperations.js";
import { JsonStateStore } from "../state/jsonStateStore.js";
import { VaultRegistry } from "../vaults/vaultRegistry.js";

export type Runtime = {
  config: AgentRuntimeConfig;
  vaults: VaultRegistry;
  projects: ProjectOperationsApi;
  changeSets: ChangeSetOperations;
  /** The event log. Absent when state is still a `state.json` file. */
  engine?: Engine;
  /** Leases on named resources. Event log only. */
  leases?: LeaseService;
  /**
   * Release what the runtime holds open. For the event log this closes the
   * writer's segment, which is what makes its entries visible to other
   * machines, so every process should call it before exiting.
   */
  close(): Promise<void>;
};

const DAY_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_CADENCE_DAYS = 7;
export const DEFAULT_RETENTION_DAYS = 30;

/** The retention window a config asks for, in milliseconds. */
export function retentionMs(compaction: CompactionConfig | undefined): number {
  return (compaction?.retentionDays ?? DEFAULT_RETENTION_DAYS) * DAY_MS;
}

/**
 * Compact if the config allows it and a snapshot is due. Runs as a process
 * exits, and never fails the command that happened to be exiting.
 */
async function compactIfDue(engine: Engine, compaction: CompactionConfig | undefined): Promise<void> {
  if (compaction?.auto === false) {
    return;
  }
  try {
    const cadenceMs = (compaction?.cadenceDays ?? DEFAULT_CADENCE_DAYS) * DAY_MS;
    if (await engine.compactionDue(cadenceMs)) {
      await engine.compact({ retentionMs: retentionMs(compaction) });
    }
  } catch {
    // Compaction is housekeeping. The next process will try again.
  }
}

export type CreateRuntimeOptions = {
  /** Who is writing. Defaults to what the environment says. */
  writer?: ResolveWriterOptions;
};

/** Every rule set the runtime folds with. */
export function createRules(): RuleRegistry {
  return new RuleRegistry([ledgerRules, projectRules, leaseRules]);
}

/** Paths inside the state directory when state is the event log. */
export function logStatePaths(stateDir: string): {
  log: string;
  locks: string;
  index: string;
} {
  return {
    // The only directory meant to be shared between machines.
    log: join(stateDir, "log"),
    locks: join(stateDir, "locks"),
    index: join(stateDir, "index.sqlite"),
  };
}

/** The event log engine for a state directory, writing as `writer`. Opens nothing yet. */
export function createEngine(
  stateDir: string,
  writer: WriterIdentity,
  options: Pick<EngineOptions, "captureCause" | "now"> = {},
): Engine {
  const paths = logStatePaths(stateDir);

  return new Engine({
    store: new FsSegmentStore({ root: paths.log, lockDir: paths.locks, host: writer.host }),
    indexPath: paths.index,
    rules: createRules(),
    writer,
    ...options,
  });
}

/** Assemble services from normalized configuration without filesystem writes. */
export function createRuntime(
  config: AgentRuntimeConfig,
  options: CreateRuntimeOptions = {},
): Runtime {
  const vaults = new VaultRegistry(config.vaults);

  if (config.state.type === "log") {
    const engine = createEngine(config.state.path, resolveWriterIdentity(options.writer));
    new LedgerNotes(engine, vaults).attach();
    const leases = new LeaseService(engine);

    return {
      config,
      vaults,
      projects: new LogProjectOperations(engine, vaults),
      changeSets: new ChangeSetService(engine),
      engine,
      leases,
      close: async () => {
        leases.stop();
        if (engine.wasUsed()) {
          await compactIfDue(engine, config.state.compaction);
        }
        await engine.close();
      },
    };
  }

  const stateStore = new JsonStateStore(config.state.path);

  return {
    config,
    vaults,
    projects: new ProjectOperations(stateStore, vaults),
    changeSets: new LegacyChangeSetOperations(new JsonChangeSetService(stateStore, vaults)),
    close: async () => undefined,
  };
}

export async function loadRuntime(
  options: LoadConfigOptions = {},
): Promise<Runtime> {
  return createRuntime(await loadConfig(options));
}

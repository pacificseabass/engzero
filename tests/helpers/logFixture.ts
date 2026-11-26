import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ChangeSetService } from "../../src/consumers/ledger/changeSetService.js";
import { LedgerNotes } from "../../src/consumers/ledger/ledgerNotes.js";
import { LogProjectOperations } from "../../src/consumers/ledger/projectOperations.js";
import { LeaseService } from "../../src/consumers/lease/leaseService.js";
import { Engine } from "../../src/engine/engine.js";
import { FsSegmentStore } from "../../src/engine/segments/fsSegmentStore.js";
import type { WriterIdentity } from "../../src/engine/writer.js";
import { createRules, logStatePaths } from "../../src/runtime/createRuntime.js";
import { VaultRegistry } from "../../src/vaults/vaultRegistry.js";
import type { VaultCapability, VaultConfig } from "../../src/vaults/vaultTypes.js";

export type LogFixtureOptions = {
  capabilities?: VaultCapability[];
  writer?: Partial<WriterIdentity>;
};

export type LogSession = {
  engine: Engine;
  changeSets: ChangeSetService;
  projects: LogProjectOperations;
  notes: LedgerNotes;
  leases: LeaseService;
};

/** A clock tests can move. Each read advances one second so entries get distinct times. */
export function testClock(start = "2026-02-01T00:00:00.000Z") {
  let current = Date.parse(start);

  return {
    now: () => {
      const value = new Date(current);
      current += 1000;

      return value;
    },
    advance: (ms: number) => {
      current += ms;
    },
    peek: () => new Date(current),
  };
}

/**
 * A state directory and vault on disk, with as many sessions over them as a
 * test opens. Each session is its own engine, as a separate process would be.
 */
export async function createLogFixture(options: LogFixtureOptions = {}) {
  const rootPath = await mkdtemp(join(tmpdir(), "engzero-log-fixture-"));
  const stateDir = join(rootPath, "state");
  const paths = logStatePaths(stateDir);
  const vault: VaultConfig = {
    id: "agent",
    label: "Agent Vault",
    rootPath: join(rootPath, "vault"),
    capabilities: options.capabilities ?? ["read", "write", "append"],
  };
  const vaults = new VaultRegistry([vault]);
  const clock = testClock();
  const engines: Engine[] = [];

  /**
   * Open a session. `machine` gives it its own index and locks, as another
   * machine sharing only the log directory would have.
   */
  const open = (writer: Partial<WriterIdentity> = {}, machine?: string): LogSession => {
    const local = machine === undefined ? paths : logStatePaths(join(rootPath, machine));
    const identity: WriterIdentity = {
      client: "test",
      session: "s1",
      host: "alpha",
      ...options.writer,
      ...writer,
    };
    const engine = new Engine({
      store: new FsSegmentStore({
        root: paths.log,
        lockDir: local.locks,
        host: identity.host,
        idleCloseMs: 0,
      }),
      indexPath: local.index,
      rules: createRules(),
      writer: identity,
      now: clock.now,
      captureCause: async () => ({}),
    });
    engines.push(engine);
    const notes = new LedgerNotes(engine, vaults);
    notes.attach();

    return {
      engine,
      notes,
      changeSets: new ChangeSetService(engine, clock.now),
      projects: new LogProjectOperations(engine, vaults),
      // Tests move the clock themselves, so nothing heartbeats behind their back.
      leases: new LeaseService(engine, { now: clock.peek, heartbeatMs: 0 }),
    };
  };

  const cleanup = async () => {
    await Promise.all(engines.map((engine) => engine.close().catch(() => undefined)));
    await rm(rootPath, { recursive: true, force: true });
  };

  return { rootPath, stateDir, paths, vault, vaults, clock, open, cleanup, ...open() };
}

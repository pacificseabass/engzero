import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ChangeSetService } from "../../src/changeSets/changeSetService.js";
import { ProjectService } from "../../src/projects/projectService.js";
import type { AgentRuntimeState } from "../../src/state/stateTypes.js";
import { VaultRegistry } from "../../src/vaults/vaultRegistry.js";
import { InMemoryStateStore } from "./inMemoryStateStore.js";

/**
 * A `state.json` written by the real `state.json` services, then touched up
 * the way a month of use leaves one: a lesson in note text, state edited
 * without an event, fields the services never set.
 */
export async function buildLegacyState(): Promise<{
  state: AgentRuntimeState;
  vaultDir: string;
  ids: { busy: string; quiet: string; closed: string };
}> {
  const vaultDir = await mkdtemp(join(tmpdir(), "engzero-legacy-vault-"));
  const vaults = new VaultRegistry([
    { id: "agent", label: "Agent", rootPath: vaultDir, capabilities: ["read", "write", "append"] },
  ]);
  const store = new InMemoryStateStore();
  const projects = new ProjectService(store, vaults);
  const changeSets = new ChangeSetService(store, vaults);
  await projects.init({ projectId: "demo", name: "Demo" });
  await projects.init({ projectId: "homelab" });

  const busy = await changeSets.create({ projectId: "demo", goal: "Ship the importer", source: "cli" });
  await changeSets.setStatus(busy.id, "planning");
  await changeSets.addPlanItem(busy.id, "Map events to targets");
  await changeSets.addPlanItem(busy.id, "Write the round trip test");
  await changeSets.setStatus(busy.id, "executing");
  await changeSets.addFileChanged(busy.id, "src/consumers/ledger/importStateJson.ts");
  await changeSets.addFileChanged(busy.id, "src/consumers/ledger/importStateJson.ts");
  await changeSets.appendEvent(busy.id, {
    type: "note",
    message: 'actor=claude host=tlaloc took over the branch',
    data: { branch: "feature-x" },
  });
  await changeSets.appendEvent(busy.id, {
    type: "note",
    message: 'sqlite-lesson/v1 {"key":"wal-over-file-sync","rule":"Never sync a SQLite file"}',
  });
  await changeSets.appendEvent(busy.id, { type: "failure_recorded", message: "Build failed once" });
  await changeSets.addValidation(busy.id, {
    kind: "test",
    status: "failed",
    summary: "2 of 40 failed",
    command: "pnpm test",
  });
  await changeSets.addValidation(busy.id, { kind: "build", status: "passed", summary: "tsc clean" });
  await changeSets.setStatus(busy.id, "validating");

  const quiet = await changeSets.create({
    projectId: "homelab",
    goal: "Rotate the backup key",
    title: "Backup key",
    source: "manual",
    riskLevel: "high",
  });

  const closed = await changeSets.create({ projectId: "demo", goal: "Tidy the README", source: "chat" });
  await changeSets.close(closed.id, "README tidied");

  const state = await store.load();
  const busyState = state.changeSets[busy.id];
  const quietState = state.changeSets[quiet.id];
  if (busyState === undefined || quietState === undefined) {
    throw new Error("Fixture change sets are missing.");
  }

  // State nobody recorded an event for.
  busyState.plan.push("Added by hand");
  busyState.filesChanged.push("docs/notes.md");
  busyState.testsRun.push({
    id: "val_manual",
    timestamp: "2026-01-10T00:00:00.000Z",
    kind: "manual",
    status: "skipped",
    summary: "Checked by eye",
    logPath: "/tmp/eyes.log",
  });
  busyState.rollbackNotes = "Revert the import commit";
  busyState.deploymentImpact = { hasDeploymentImpact: true, environments: ["prod"], summary: "Schema" };
  busyState.modelTrace = {
    mode: "single",
    models: [{ provider: "anthropic", model: "claude", role: "executor" }],
  };
  busyState.memoryUpdates.push({
    id: "mem_1",
    type: "lesson",
    obsidianPath: "03-Lessons/wal.md",
    summary: "WAL lesson",
  });
  // A status the lifecycle would have refused, set without an event.
  quietState.status = "deployed";
  state.memoryUpdates.mem_1 = {
    id: "mem_1",
    type: "lesson",
    obsidianPath: "03-Lessons/wal.md",
    summary: "WAL lesson",
  };

  return { state, vaultDir, ids: { busy: busy.id, quiet: quiet.id, closed: closed.id } };
}

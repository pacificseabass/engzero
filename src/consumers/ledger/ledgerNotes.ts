import { renderChangeSetNote } from "../../changeSets/changeSetRenderer.js";
import type { Engine, EngineChange } from "../../engine/engine.js";
import { MarkdownWriter, type WriteNoteResult } from "../../markdown/markdownWriter.js";
import {
  getProjectManifestPath,
  renderProjectManifestNote,
} from "../../projects/projectManifest.js";
import type { ProjectManifest } from "../../projects/projectTypes.js";
import type { VaultRegistry } from "../../vaults/vaultRegistry.js";
import { loadChangeSet } from "./changeSetView.js";
import {
  type ChangeSetDoc,
  LEDGER_PREFIX,
  PROJECT_PREFIX,
  changeSetKey,
  parseLedgerTarget,
  projectTarget,
} from "./ledgerTypes.js";

/**
 * Renders vault notes from the projection. Notes are a view of the log, never
 * a second source of truth: they are rewritten whenever what they show
 * changes, whether the change was written here or arrived by sync.
 */
export class LedgerNotes {
  private readonly writer: MarkdownWriter;

  constructor(
    private readonly engine: Engine,
    private readonly vaults: VaultRegistry,
  ) {
    this.writer = new MarkdownWriter(vaults);
  }

  /** Start rendering on every change. Returns a function that stops it. */
  attach(): () => void {
    return this.engine.onChange((change) => this.handle(change));
  }

  async handle(change: EngineChange): Promise<void> {
    if (change.source === "poll") {
      // Folded by another process on this machine, which rendered the notes.
      return;
    }
    const changeSets = new Set<string>();
    const projects = new Set<string>();

    for (const key of change.docs) {
      const [prefix, id, ...rest] = key.split("/");
      if (rest.length > 0 || !id) {
        continue;
      }
      if (prefix === LEDGER_PREFIX) {
        changeSets.add(id);
      } else if (prefix === PROJECT_PREFIX) {
        projects.add(id);
      }
    }
    // An event can leave the folded document as it was and still belong in the note.
    for (const entry of change.entries) {
      const parsed = parseLedgerTarget(entry.target);
      if (parsed !== null) {
        changeSets.add(parsed.changeSetId);
      }
    }

    for (const id of projects) {
      await this.renderProject(id);
      // Change sets that arrived before their project could not be placed in
      // a vault until now.
      const rows = await this.engine.select<{ id: string }>(
        "SELECT id FROM changesets WHERE project_id = ?",
        id,
      );
      for (const row of rows) {
        changeSets.add(row.id);
      }
    }
    for (const id of changeSets) {
      await this.renderChangeSet(id);
    }
  }

  /** Write a change set's note. Returns null when it cannot be placed in a vault yet. */
  async renderChangeSet(id: string): Promise<WriteNoteResult | null> {
    // Cheap checks first: loading a whole timeline to then find the note has
    // nowhere to go would be wasted on every write.
    const doc = await this.engine.doc<ChangeSetDoc>(changeSetKey(id));
    if (doc === undefined || doc.obsidianPath === "") {
      return null;
    }
    const project = await this.engine.doc<ProjectManifest>(projectTarget(doc.projectId));
    if (project === undefined || this.vaults.get(project.vaultNamespace) === null) {
      // The project, or its vault, is not on this machine yet. The project's
      // registration triggers a render when it arrives.
      return null;
    }
    const changeSet = await loadChangeSet(this.engine, id, { all: true });
    if (changeSet === null) {
      return null;
    }

    return this.writer.writeNote({
      vaultId: project.vaultNamespace,
      relativePath: changeSet.obsidianPath,
      contents: renderChangeSetNote(changeSet).contents,
    });
  }

  async renderProject(id: string): Promise<WriteNoteResult | null> {
    const project = await this.engine.doc<ProjectManifest>(projectTarget(id));
    if (project === undefined) {
      return null;
    }
    // A project registered on another machine may name a vault this one lacks.
    if (this.vaults.get(project.vaultNamespace) === null) {
      return null;
    }

    return this.writer.writeNote({
      vaultId: project.vaultNamespace,
      relativePath: getProjectManifestPath(id),
      contents: renderProjectManifestNote(project),
    });
  }
}

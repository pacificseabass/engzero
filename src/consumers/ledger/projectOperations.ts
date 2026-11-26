import type { Engine } from "../../engine/engine.js";
import { getProjectManifestPath } from "../../projects/projectManifest.js";
import { assertValidProjectId, buildProjectManifest } from "../../projects/projectService.js";
import type { InitProjectInput, ProjectManifest } from "../../projects/projectTypes.js";
import { InvalidStateError, ProjectAlreadyExistsError } from "../../util/errors.js";
import type { VaultRegistry } from "../../vaults/vaultRegistry.js";
import { PROJECT_PREFIX, projectTarget } from "./ledgerTypes.js";
import type { InitProjectResult, ProjectOperationsApi } from "./operations.js";

/**
 * Projects over the event log. Registering a project is one entry; its
 * manifest note is rendered from the projection like every other note.
 *
 * The entry is appended before the note is written, so a failed note write
 * leaves the project registered without a note. That is the same contract the
 * `state.json` store has.
 */
export class LogProjectOperations implements ProjectOperationsApi {
  constructor(
    private readonly engine: Engine,
    private readonly vaults: VaultRegistry,
  ) {}

  async init(input: InitProjectInput): Promise<InitProjectResult> {
    assertValidProjectId(input.projectId);
    const project = buildProjectManifest(input);
    if (this.vaults.get(project.vaultNamespace) === null) {
      throw new InvalidStateError(
        `Vault namespace not found for project: ${project.vaultNamespace}`,
        "project-vault-not-found",
      );
    }
    if ((await this.engine.doc(projectTarget(project.projectId))) !== undefined) {
      throw new ProjectAlreadyExistsError(project.projectId);
    }

    await this.engine.emit({
      target: projectTarget(project.projectId),
      kind: "project_registered",
      body: { text: `Project registered: ${project.projectId}`, manifest: project },
    });

    const resolved = this.vaults.resolvePath(
      project.vaultNamespace,
      getProjectManifestPath(project.projectId),
    );

    return {
      project,
      note: {
        vaultId: resolved.vaultId,
        relativePath: resolved.relativePath,
        absolutePath: resolved.absolutePath,
      },
    };
  }

  async get(projectId: string): Promise<ProjectManifest | null> {
    assertValidProjectId(projectId);

    return (await this.engine.doc<ProjectManifest>(projectTarget(projectId))) ?? null;
  }

  async list(): Promise<ProjectManifest[]> {
    return (await this.engine.docs<ProjectManifest>(`${PROJECT_PREFIX}/`)).map(
      (doc) => doc.value,
    );
  }
}

import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { renderChangeSetNote } from "../../../src/changeSets/changeSetRenderer.js";
import { renderProjectManifestNote } from "../../../src/projects/projectManifest.js";
import {
  InvalidPath,
  InvalidProjectId,
  InvalidStateError,
  ProjectAlreadyExistsError,
  VaultPermissionError,
} from "../../../src/util/errors.js";
import type { VaultCapability } from "../../../src/vaults/vaultTypes.js";
import { createLogFixture } from "../../helpers/logFixture.js";

type Fixture = Awaited<ReturnType<typeof createLogFixture>>;
const fixtures: Fixture[] = [];

afterEach(async () => {
  await Promise.all(fixtures.map((fixture) => fixture.cleanup()));
  fixtures.length = 0;
});

async function createFixture(capabilities?: VaultCapability[]): Promise<Fixture> {
  const fixture = await createLogFixture({ capabilities });
  fixtures.push(fixture);

  return fixture;
}

describe("LogProjectOperations", () => {
  it("registers the project in the log and writes its manifest note", async () => {
    const { vault, projects, engine } = await createFixture();

    const { project, note } = await projects.init({
      projectId: "agent-runtime",
      riskProfile: "high",
    });

    expect(await engine.doc("project/agent-runtime")).toEqual(project);
    expect(note).toEqual({
      vaultId: "agent",
      relativePath: "04-Projects/agent-runtime/ProjectManifest.md",
      absolutePath: join(vault.rootPath, "04-Projects", "agent-runtime", "ProjectManifest.md"),
    });
    await expect(readFile(note.absolutePath, "utf8")).resolves.toBe(
      renderProjectManifestNote(project),
    );
  });

  it("reads back registered projects", async () => {
    const { projects } = await createFixture();
    const { project } = await projects.init({ projectId: "demo", name: "Demo" });
    const { project: other } = await projects.init({ projectId: "another" });

    await expect(projects.get("demo")).resolves.toEqual(project);
    await expect(projects.get("missing")).resolves.toBeNull();
    await expect(projects.list()).resolves.toEqual([other, project]);
  });

  it("rejects duplicate initialization without overwriting state or the note", async () => {
    const { projects, engine } = await createFixture();
    const { project, note } = await projects.init({ projectId: "demo" });
    const contents = "User edited this manifest.\n";
    await writeFile(note.absolutePath, contents);

    await expect(projects.init({ projectId: "demo", name: "Replacement" })).rejects.toThrow(
      ProjectAlreadyExistsError,
    );

    expect(await engine.doc("project/demo")).toEqual(project);
    await expect(readFile(note.absolutePath, "utf8")).resolves.toBe(contents);
    expect(await engine.count({ target: "project/demo" })).toBe(1);
  });

  it("rejects an invalid id or an unknown vault before writing anything", async () => {
    const { projects, engine } = await createFixture();

    await expect(projects.init({ projectId: "Not Valid" })).rejects.toThrow(InvalidProjectId);
    await expect(
      projects.init({ projectId: "demo", vaultNamespace: "elsewhere" }),
    ).rejects.toThrow(InvalidStateError);
    expect(await engine.count()).toBe(0);
  });

  it("keeps registration in the log when the vault rejects the note write", async () => {
    const { vault, projects, open } = await createFixture(["read"]);

    await expect(projects.init({ projectId: "demo" })).rejects.toThrow(VaultPermissionError);

    // The existing partial-failure contract: no rollback or retry recovery.
    await expect(open({ session: "s2" }).projects.get("demo")).resolves.toMatchObject({
      projectId: "demo",
      vaultNamespace: "agent",
    });
    await expect(
      readFile(join(vault.rootPath, "04-Projects/demo/ProjectManifest.md")),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await expect(projects.init({ projectId: "demo" })).rejects.toThrow(ProjectAlreadyExistsError);
  });

  it("keeps registration in the log when a manifest parent is a file", async () => {
    const { vault, projects, engine } = await createFixture();
    const { mkdir } = await import("node:fs/promises");
    await mkdir(vault.rootPath, { recursive: true });
    const blockedPath = join(vault.rootPath, "04-Projects");
    await writeFile(blockedPath, "Keep this file.\n");

    await expect(projects.init({ projectId: "demo" })).rejects.toThrow(InvalidPath);

    expect(await engine.doc("project/demo")).toMatchObject({ projectId: "demo" });
    await expect(readFile(blockedPath, "utf8")).resolves.toBe("Keep this file.\n");
  });
});

describe("LedgerNotes", () => {
  it("renders notes for changes that arrive from another machine", async () => {
    const { vault, open, engine } = await createFixture();
    // The other machine has its own index and no vault of its own to write to
    // here; only its log segments reach this one.
    const remote = open({ host: "beta", session: "r1" }, "beta-state");
    await remote.projects.init({ projectId: "demo" });
    const created = await remote.changeSets.create({
      projectId: "demo",
      goal: "Written elsewhere",
      source: "cli",
    });
    await remote.changeSets.appendEvent(created.id, { type: "note", message: "From beta" });
    await remote.engine.close();

    const { rm } = await import("node:fs/promises");
    await rm(vault.rootPath, { recursive: true, force: true });
    await engine.sync();

    const expected = await open({ session: "s3" }).changeSets.get(created.id, { all: true });
    await expect(readFile(join(vault.rootPath, created.obsidianPath), "utf8")).resolves.toBe(
      renderChangeSetNote(expected as NonNullable<typeof expected>).contents,
    );
    await expect(
      readFile(join(vault.rootPath, "04-Projects/demo/ProjectManifest.md"), "utf8"),
    ).resolves.toContain("# Project Manifest: demo");
  });

  it("skips a change set whose project has not arrived yet", async () => {
    const { notes, engine } = await createFixture();
    await engine.emit({
      target: "ledger/cs_20260201_orphan/meta",
      kind: "created",
      body: { projectId: "not-here", title: "Orphan", obsidianPath: "02-Change-Sets/x.md" },
    });

    await expect(notes.renderChangeSet("cs_20260201_orphan")).resolves.toBeNull();
    await expect(notes.renderChangeSet("cs_missing")).resolves.toBeNull();
    await expect(notes.renderProject("not-here")).resolves.toBeNull();
  });
});

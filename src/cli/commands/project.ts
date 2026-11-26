import { type Command } from "commander";

import type { RiskProfile } from "../../projects/projectTypes.js";
import { ProjectNotFoundError, RuntimeError } from "../../util/errors.js";
import { formatProject, formatProjectInit, formatProjectList } from "../formatters.js";
import { pickString, requireValue, stdinFields, withEngzero } from "../runtime.js";

export { formatProject, formatProjectInit, formatProjectList } from "../formatters.js";

type ProjectInitOptions = {
  name?: string;
  type?: string;
  memoryNamespace?: string;
  vault?: string;
  risk?: string;
  jsonStdin?: boolean;
  json?: boolean;
};

export function addProjectSubcommand(program: Command): void {
  const project = program
    .command("project")
    .description("Manage project capsules");

  const init = project
    .command("init [projectId]")
    .description("Create a project capsule in runtime state")
    .option("--name <name>", "Project display name")
    .option("--type <type>", "Project type")
    .option("--memory-namespace <namespace>", "Memory namespace")
    .option("--vault <vaultId>", "Vault namespace/id")
    .option("--risk <risk>", "Risk profile: low, medium, or high")
    .option("--json-stdin", "Read the values as one JSON object from stdin instead of flags")
    .option("--json", "Print created project as JSON")
    .action(async (given: string | undefined, options: ProjectInitOptions) => {
      const fields = await stdinFields(options);
      const projectId = requireValue(init, pickString(fields, "projectId", given), "<projectId>");
      const riskProfile = parseRiskProfile(pickString(fields, "riskProfile", options.risk));
      const { project: created, note } = await withEngzero((ez) =>
        ez.projects.init({
          projectId,
          name: pickString(fields, "name", options.name),
          projectType: pickString(fields, "projectType", options.type),
          memoryNamespace: pickString(fields, "memoryNamespace", options.memoryNamespace),
          vaultNamespace: pickString(fields, "vaultNamespace", options.vault),
          riskProfile,
        }),
      );

      console.log(formatProjectInit(created, options, note));
    });

  project
    .command("list")
    .description("List registered projects")
    .option("--json", "Print projects as JSON")
    .action(async (options: { json?: boolean }) => {
      const projects = await withEngzero((ez) => ez.projects.list());

      console.log(formatProjectList(projects, options));
    });

  project
    .command("show <projectId>")
    .description("Show a registered project")
    .option("--json", "Print project as JSON")
    .action(async (projectId: string, options: { json?: boolean }) => {
      const found = await withEngzero((ez) => ez.projects.get(projectId));

      if (found === null) {
        throw new ProjectNotFoundError(`Project not found: ${projectId}`);
      }

      console.log(formatProject(found, options));
    });
}

function parseRiskProfile(value: string | undefined): RiskProfile | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (value === "low" || value === "medium" || value === "high") {
    return value;
  }

  throw new RuntimeError(
    `Invalid risk profile: ${value}. Expected low, medium, or high.`,
    "invalid-risk-profile",
  );
}

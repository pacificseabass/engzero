import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";

import { formatProject, formatProjectInit, formatProjectList } from "../../cli/formatters.js";
import { ProjectNotFoundError } from "../../util/errors.js";
import { toolResult } from "../errors.js";
import { READ_ONLY, type ToolContext, WRITES } from "../server.js";

export function registerProjectTools(server: McpServer, { ez, handle }: ToolContext): void {
  server.registerTool(
    "project_list",
    {
      title: "List projects",
      description: "List the registered projects.",
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    handle(async () => {
      const projects = await ez.projects.list();

      return toolResult(formatProjectList(projects), { projects });
    }),
  );

  server.registerTool(
    "project_show",
    {
      title: "Show a project",
      description: "Show one registered project.",
      inputSchema: z.object({ projectId: z.string().min(1) }),
      annotations: READ_ONLY,
    },
    handle(async ({ projectId }: { projectId: string }) => {
      const project = await ez.projects.get(projectId);
      if (project === null) {
        throw new ProjectNotFoundError(`Project not found: ${projectId}`);
      }

      return toolResult(formatProject(project), { project });
    }),
  );

  server.registerTool(
    "project_init",
    {
      title: "Register a project",
      description:
        "Register a project and write its manifest note. Change sets belong to a project.",
      inputSchema: z.object({
        projectId: z
          .string()
          .min(1)
          .describe("Lowercase letters, digits and dashes, starting with a letter or digit."),
        name: z.string().optional(),
        projectType: z.string().optional(),
        memoryNamespace: z.string().optional(),
        vaultNamespace: z.string().optional().describe("Vault id. Defaults to `agent`."),
        riskProfile: z.enum(["low", "medium", "high"]).optional(),
      }),
      annotations: WRITES,
    },
    handle(
      async (args: {
        projectId: string;
        name?: string;
        projectType?: string;
        memoryNamespace?: string;
        vaultNamespace?: string;
        riskProfile?: "low" | "medium" | "high";
      }) => {
        const { project, note } = await ez.projects.init(args);

        return toolResult(formatProjectInit(project, {}, note), { project, note });
      },
    ),
  );
}

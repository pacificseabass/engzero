import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod";

import { formatLeaseOutcome, formatWho } from "../../cli/commands/lease.js";
import type { LeaseOutcome } from "../../consumers/lease/leaseService.js";
import { toolResult } from "../errors.js";
import { READ_ONLY, type ToolContext, WRITES } from "../server.js";

const resource = z
  .string()
  .min(1)
  .describe("A named resource, for example branch/feature-x, cs/<change set id> or pr/8912.");

/**
 * Not holding a resource is an answer, not an error: the model needs to read
 * who holds it and decide what to do.
 */
function outcome(result: LeaseOutcome) {
  return toolResult(formatLeaseOutcome(result), result);
}

export function registerLeaseTools(server: McpServer, { ez, handle }: ToolContext): void {
  server.registerTool(
    "lease_who",
    {
      title: "Who holds what",
      description:
        "List every live lease: the resource, who holds it, when it expires and when it last " +
        "heartbeated. Check this before starting work on a branch or change set.",
      inputSchema: z.object({}),
      annotations: READ_ONLY,
    },
    handle(async () => {
      const leases = await ez.who();

      return toolResult(formatWho(leases), { leases });
    }),
  );

  server.registerTool(
    "lease_claim",
    {
      title: "Claim a resource",
      description:
        "Claim a resource before working on it. If someone else holds it, `held` is false and " +
        "`holder` says who, until when. A lease you hold is renewed automatically while this " +
        "server runs; release it when you are done.",
      inputSchema: z.object({
        resource,
        ttlMinutes: z
          .number()
          .positive()
          .optional()
          .describe("How long the claim lasts without a heartbeat. Defaults to 10."),
      }),
      annotations: WRITES,
    },
    handle(async (args: { resource: string; ttlMinutes?: number }) =>
      outcome(
        await ez.claim(
          args.resource,
          args.ttlMinutes === undefined ? {} : { ttlMs: Math.round(args.ttlMinutes * 60_000) },
        ),
      ),
    ),
  );

  server.registerTool(
    "lease_heartbeat",
    {
      title: "Renew a lease",
      description: "Renew a lease you hold. Usually unnecessary: held leases renew on a timer.",
      inputSchema: z.object({ resource }),
      annotations: WRITES,
    },
    handle(async (args: { resource: string }) => outcome(await ez.heartbeat(args.resource))),
  );

  server.registerTool(
    "lease_release",
    {
      title: "Release a lease",
      description: "Give up a lease you hold, so others can claim the resource.",
      inputSchema: z.object({ resource }),
      annotations: WRITES,
    },
    handle(async (args: { resource: string }) => outcome(await ez.release(args.resource))),
  );

  server.registerTool(
    "lease_transfer",
    {
      title: "Hand a lease over",
      description:
        "Hand a lease you hold to another writer, for a handoff. The writer id looks like " +
        "claude:<session>@<host>; `lease_who` and entry writers show them.",
      inputSchema: z.object({ resource, to: z.string().min(1) }),
      annotations: WRITES,
    },
    handle(async (args: { resource: string; to: string }) =>
      outcome(await ez.transfer(args.resource, args.to)),
    ),
  );
}

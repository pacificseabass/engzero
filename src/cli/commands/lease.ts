import { type Command } from "commander";

import type { LeaseOutcome, LiveLease } from "../../consumers/lease/leaseService.js";
import { RuntimeError } from "../../util/errors.js";
import { withEngzero } from "../runtime.js";

type JsonOption = { json?: boolean };

export function addLeaseSubcommands(program: Command): void {
  program
    .command("who")
    .description("List who holds which resource right now")
    .option("--json", "Print live leases as JSON")
    .action(async (options: JsonOption) => {
      const live = await withEngzero((ez) => ez.who());

      console.log(formatWho(live, options));
    });

  const lease = program
    .command("lease")
    .description("Claim and release named resources such as branch/feature-x or cs/<id>");

  lease
    .command("claim <resource>")
    .description("Claim a resource. Fails if someone else holds it, and says who.")
    .option("--ttl <minutes>", "How long the claim lasts without a heartbeat", "10")
    .option("--json", "Print the outcome as JSON")
    .action(async (resource: string, options: JsonOption & { ttl: string }) => {
      const minutes = Number(options.ttl);
      if (!Number.isFinite(minutes) || minutes <= 0) {
        throw new RuntimeError(
          `Invalid --ttl: ${options.ttl}. Expected a number of minutes above zero.`,
          "invalid-ttl",
        );
      }
      const outcome = await withEngzero((ez) =>
        ez.claim(resource, { ttlMs: Math.round(minutes * 60_000) }),
      );

      report(outcome, options);
    });

  lease
    .command("heartbeat <resource>")
    .description("Renew a lease this session holds")
    .option("--json", "Print the outcome as JSON")
    .action(async (resource: string, options: JsonOption) => {
      report(await withEngzero((ez) => ez.heartbeat(resource)), options);
    });

  lease
    .command("release <resource>")
    .description("Give up a lease this session holds")
    .option("--json", "Print the outcome as JSON")
    .action(async (resource: string, options: JsonOption) => {
      const outcome = await withEngzero((ez) => ez.release(resource));

      console.log(
        options.json
          ? JSON.stringify(outcome, null, 2)
          : outcome.flags.length === 0
            ? `Released ${resource}`
            : formatLeaseOutcome(outcome),
      );
      if (outcome.flags.length > 0) {
        process.exitCode = 1;
      }
    });

  lease
    .command("transfer <resource> <writer>")
    .description("Hand a lease this session holds to another writer")
    .option("--json", "Print the outcome as JSON")
    .action(async (resource: string, writer: string, options: JsonOption) => {
      const outcome = await withEngzero((ez) => ez.transfer(resource, writer));

      console.log(
        options.json
          ? JSON.stringify(outcome, null, 2)
          : outcome.holder === writer
            ? `Transferred ${resource} to ${writer} until ${outcome.expiresAt}`
            : formatLeaseOutcome(outcome),
      );
      if (outcome.holder !== writer) {
        process.exitCode = 1;
      }
    });
}

/** Print the outcome, and exit non-zero when the caller does not hold the resource. */
function report(outcome: LeaseOutcome, options: JsonOption): void {
  console.log(options.json ? JSON.stringify(outcome, null, 2) : formatLeaseOutcome(outcome));
  if (!outcome.held) {
    process.exitCode = 1;
  }
}

export function formatLeaseOutcome(outcome: LeaseOutcome): string {
  if (outcome.held) {
    return `Holding ${outcome.resource} until ${outcome.expiresAt}`;
  }
  const why = outcome.flags.length === 0 ? "" : ` (${outcome.flags.join(", ")})`;

  return outcome.holder === null
    ? `Not holding ${outcome.resource}: nobody holds it${why}`
    : `Not holding ${outcome.resource}: held by ${outcome.holder} until ${outcome.expiresAt}${why}`;
}

export function formatWho(live: LiveLease[], options: JsonOption = {}): string {
  if (options.json) {
    return JSON.stringify(live, null, 2);
  }
  if (live.length === 0) {
    return "No live leases.";
  }

  return live
    .map((lease) =>
      [lease.resource, lease.holder, `until ${lease.expiresAt}`, `heartbeat ${lease.lastHeartbeat}`].join(
        "\t",
      ),
    )
    .join("\n");
}

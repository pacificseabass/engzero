import type { EmitInput, EmitResult, Engine } from "../../engine/engine.js";
import type { Entry } from "../../engine/entry.js";
import { RuntimeError } from "../../util/errors.js";
import { REVERT_KIND } from "./ledgerRules.js";
import { parseLedgerTarget } from "./ledgerTypes.js";

/**
 * Undo one ledger entry by writing an entry that compensates for it. Nothing
 * is removed from the log: the original entry and its reversal both stay in
 * the timeline.
 *
 * The compensating entry names the reverted entry as its base. If someone
 * has written to the same target since, that shows up as a conflict on a
 * status or meta target, which is the signal that the head had moved.
 */
export async function revertLedgerEntry(
  engine: Engine,
  entry: Entry,
  options: Pick<EmitInput, "idemKey" | "cause"> = {},
): Promise<EmitResult> {
  const parsed = parseLedgerTarget(entry.target);
  if (parsed === null) {
    throw new RuntimeError(`Not a ledger entry: ${entry.id}`, "not-revertible");
  }

  const common = {
    target: entry.target,
    kind: REVERT_KIND,
    base: entry.id,
    ...options,
  };

  switch (parsed.leaf) {
    case "status": {
      // Back to what the reverted entry replaced, or to the initial status.
      const previous = entry.base === null ? null : await engine.entry(entry.base);
      const prior = previous?.entry.body.status;
      const status = typeof prior === "string" ? prior : "created";

      return engine.emit({
        ...common,
        body: { text: `Reverted to ${status}`, status, reverts: entry.id, data: { status } },
      });
    }
    case "plan":
      return engine.emit({
        ...common,
        body: {
          text: `Reverted plan item: ${String(entry.body.item)}`,
          item: entry.body.item,
          reverts: entry.id,
        },
      });
    case "files":
      return engine.emit({
        ...common,
        body: {
          text: `Reverted file: ${String(entry.body.path)}`,
          path: entry.body.path,
          reverts: entry.id,
        },
      });
    case "meta":
      // Reverting meta would mean choosing which earlier fields to restore.
      // Write the fields wanted instead.
      throw new RuntimeError(
        "A change set's meta cannot be reverted. Write the values it should have.",
        "not-revertible",
      );
    default:
      // Events and validations are history. The reversal is recorded beside them.
      return engine.emit({
        ...common,
        body: { text: `Reverted ${entry.kind} ${entry.id}`, reverts: entry.id },
      });
  }
}

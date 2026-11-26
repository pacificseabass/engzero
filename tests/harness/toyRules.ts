import { type RuleSet, RuleRegistry } from "../../src/engine/fold/rules.js";
import type { Prng } from "./prng.js";
import type { SimAction } from "./sim.js";

/**
 * Last writer wins, and a write that had not seen the current head is
 * recorded as a conflict. Sensitive to order, like a change set's status.
 */
export const toyRegisterRules: RuleSet = {
  prefix: "reg",
  version: "1",
  apply: (entry, ctx) => {
    if (ctx.conflict) {
      ctx.recordConflict();
    }
    ctx.store.putDoc(entry.target, { value: entry.body.value, by: entry.id });
  },
};

/** Append only. Order shows up directly in the document. */
const listRules: RuleSet = {
  prefix: "list",
  version: "1",
  apply: (entry, ctx) => {
    const doc = ctx.store.getDoc(entry.target) as { items: unknown[] } | undefined;
    ctx.store.putDoc(entry.target, {
      items: [...(doc?.items ?? []), entry.body.value],
    });
  },
};

export const toyRules = new RuleRegistry([toyRegisterRules, listRules]);

/** Writes spread over a few shared targets so peers collide often. */
export function toyAction(targets: number) {
  let counter = 0;

  return (prng: Prng, peerIndex: number): SimAction => {
    counter += 1;
    const slot = prng.int(0, targets - 1);
    const value = `p${peerIndex}-${counter}`;

    return prng.chance(0.6)
      ? { target: `reg/${slot}`, kind: "set", body: { value } }
      : { target: `list/${slot}`, kind: "add", body: { value } };
  };
}

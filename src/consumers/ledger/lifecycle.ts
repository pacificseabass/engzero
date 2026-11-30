import { TERMINAL_STATUSES } from "./ledgerTypes.js";

/**
 * The lifecycle a change set usually follows. It is advice: a transition
 * outside it is recorded and flagged, never refused. Refusing is what left
 * daemon change sets silently stuck in `created`.
 */
const SUGGESTED: Record<string, readonly string[]> = {
  created: ["planning", "failed"],
  planning: ["executing", "failed"],
  executing: ["validating", "failed"],
  validating: ["ready_for_review", "failed"],
  ready_for_review: ["deployed", "failed"],
  deployed: ["failed"],
  failed: ["planning"],
};

export type TransitionAdvice = "ok" | "off-lifecycle";

export function isTerminal(status: string): boolean {
  return (TERMINAL_STATUSES as readonly string[]).includes(status);
}

/**
 * Whether moving from `from` to `to` follows the suggested lifecycle. Any
 * live status may be closed or abandoned, and restating the current status is
 * not a transition.
 */
export function suggest(from: string, to: string): TransitionAdvice {
  if (from === to || isTerminal(to)) {
    return "ok";
  }

  return Object.hasOwn(SUGGESTED, from) && SUGGESTED[from].includes(to) ? "ok" : "off-lifecycle";
}

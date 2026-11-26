import type { Entry } from "../../../src/engine/entry.js";
import { type Snapshot, isSubsumed } from "./snapshot.js";

/**
 * An entry's raw log line may be deleted once the adopted snapshot covers it
 * and it has aged out. A machine never deletes an entry no snapshot has seen,
 * which includes its own writes made while offline.
 *
 * Ephemeral entries do not wait out the retention window.
 */
export function isPrunable(
  entry: Entry,
  snapshot: Snapshot | null,
  nowMs: number,
  retentionMs: number,
): boolean {
  if (snapshot === null || !isSubsumed(snapshot, entry)) {
    return false;
  }
  if (entry.tier === "ephemeral") {
    return true;
  }

  return Date.parse(entry.ts) < nowMs - retentionMs;
}

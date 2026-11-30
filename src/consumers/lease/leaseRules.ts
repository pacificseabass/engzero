import type { Entry, WriterId } from "../../engine/entry.js";
import type { FoldStore, RuleSet, SqlRunner } from "../../engine/fold/rules.js";

export const LEASE_PREFIX = "lease";

export const LEASE_KINDS = ["claim", "heartbeat", "release", "transfer"] as const;

export const DEFAULT_LEASE_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_HEARTBEAT_MS = 60 * 1000;

/**
 * Who holds a named resource. Resources are arbitrary strings the client
 * chooses: `cs/42`, `branch/feature-x`, `pr/8912`, `migration-range/0400-0499`.
 *
 * `holder` stays set after the lease runs out, so the last holder can still
 * be shown. Whether a lease is live is always `holder !== null` and
 * `expiresAt` in the future.
 */
export type LeaseState = {
  resource: string;
  holder: WriterId | null;
  claimedAt: string;
  expiresAt: string;
  lastHeartbeat: string;
  ttlMs: number;
};

export function leaseTarget(resource: string): string {
  return `${LEASE_PREFIX}/${resource}`;
}

export function resourceOf(target: string): string {
  return target.slice(LEASE_PREFIX.length + 1);
}

/** The writer holding a resource at a given time, or null. */
export function holderAt(lease: LeaseState | undefined, at: string): WriterId | null {
  return lease !== undefined && lease.holder !== null && Date.parse(lease.expiresAt) > Date.parse(at)
    ? lease.holder
    : null;
}

/** Read a lease from fold state, for rules that care whether a resource is held. */
export function leaseIn(store: FoldStore, resource: string): LeaseState | undefined {
  return store.getDoc(leaseTarget(resource)) as LeaseState | undefined;
}

function ttlOf(entry: Entry, fallback: number): number {
  const ttl = entry.body.ttlMs;

  return typeof ttl === "number" && Number.isFinite(ttl) && ttl > 0 ? ttl : fallback;
}

/**
 * Fold rules for `lease/<resource>`.
 *
 * Leases are advisory and never block a write. Entries are folded in log
 * order, so of two claims made without seeing each other, the one that orders
 * first holds and the other is recorded and flagged with who holds it.
 *
 * Expiry is judged by the time an entry was written. A heartbeat that arrives
 * after the lease ran out does not revive it: the holder has to claim again,
 * and by then someone else may hold it.
 */
export const leaseRules: RuleSet = {
  prefix: LEASE_PREFIX,
  version: "2",
  apply: (entry, ctx) => {
    const resource = resourceOf(entry.target);
    if (resource.length === 0) {
      ctx.flag("unknown-target");

      return;
    }
    const current = ctx.store.getDoc(entry.target) as LeaseState | undefined;
    const holder = holderAt(current, entry.ts);
    const held = (): Record<string, unknown> => ({
      resource,
      holder,
      expiresAt: current?.expiresAt,
    });
    const put = (next: Omit<LeaseState, "resource">) => {
      ctx.store.putDoc(entry.target, { resource, ...next });
    };

    const renew = (nextHolder: string, claimedAt: string, heartbeat: string, ttlMs: number) => {
      const end = new Date(Date.parse(heartbeat) + ttlMs);
      // The index compares four-digit UTC timestamps in lexical order.
      if (!Number.isFinite(end.getTime()) || end.getUTCFullYear() > 9999 || end.getUTCFullYear() < 0) {
        ctx.flag("invalid-expiry");
        return;
      }
      put({ holder: nextHolder, claimedAt, lastHeartbeat: heartbeat, ttlMs, expiresAt: end.toISOString() });
    };

    switch (entry.kind) {
      case "claim": {
        if (holder !== null && holder !== entry.writer) {
          ctx.flag("lease-held", held());

          return;
        }
        const ttlMs = ttlOf(entry, DEFAULT_LEASE_TTL_MS);
        const continuing = holder === entry.writer && current !== undefined;
        const heartbeat = continuing && Date.parse(current.lastHeartbeat) > Date.parse(entry.ts)
          ? current.lastHeartbeat : entry.ts;
        renew(entry.writer, continuing ? current.claimedAt : entry.ts, heartbeat, ttlMs);

        return;
      }
      case "heartbeat": {
        if (current === undefined || holder !== entry.writer) {
          ctx.flag(
            current?.holder === entry.writer ? "lease-expired" : "not-holder",
            held(),
          );

          return;
        }
        if (Date.parse(entry.ts) >= Date.parse(current.lastHeartbeat)) {
          renew(entry.writer, current.claimedAt, entry.ts, current.ttlMs);
        }

        return;
      }
      case "release": {
        if (current === undefined || holder !== entry.writer) {
          ctx.flag(
            current?.holder === entry.writer ? "lease-expired" : "not-holder",
            held(),
          );

          return;
        }
        put({ ...current, holder: null, expiresAt: entry.ts });

        return;
      }
      case "transfer": {
        const to = entry.body.to;
        if (typeof to !== "string" || to.length === 0) {
          ctx.flag("invalid-transfer");

          return;
        }
        if (current === undefined || holder !== entry.writer) {
          ctx.flag(
            current?.holder === entry.writer ? "lease-expired" : "not-holder",
            held(),
          );

          return;
        }
        const ttlMs = ttlOf(entry, current.ttlMs);
        renew(to, entry.ts, entry.ts, ttlMs);

        return;
      }
      default:
        ctx.flag("unknown-kind", { kind: entry.kind });
    }
  },
  tables: {
    schema: [
      `CREATE TABLE IF NOT EXISTS leases(
         resource TEXT PRIMARY KEY,
         holder TEXT,
         claimed_at TEXT NOT NULL,
         expires_at TEXT NOT NULL,
         last_heartbeat TEXT NOT NULL,
         ttl_ms INTEGER NOT NULL
       ) WITHOUT ROWID`,
      `CREATE INDEX IF NOT EXISTS leases_live ON leases(expires_at) WHERE holder IS NOT NULL`,
      `CREATE INDEX IF NOT EXISTS leases_holder ON leases(holder) WHERE holder IS NOT NULL`,
    ],
    names: ["leases"],
    onDoc: mirrorLease,
  },
};

function mirrorLease(sql: SqlRunner, key: string, value: unknown): void {
  const resource = resourceOf(key);
  if (value === undefined) {
    sql.run("DELETE FROM leases WHERE resource = ?", resource);

    return;
  }
  const lease = value as LeaseState;
  sql.run(
    `INSERT INTO leases(resource, holder, claimed_at, expires_at, last_heartbeat, ttl_ms)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(resource) DO UPDATE SET
       holder = excluded.holder, claimed_at = excluded.claimed_at,
       expires_at = excluded.expires_at, last_heartbeat = excluded.last_heartbeat,
       ttl_ms = excluded.ttl_ms`,
    resource,
    lease.holder,
    lease.claimedAt,
    lease.expiresAt,
    lease.lastHeartbeat,
    lease.ttlMs,
  );
}

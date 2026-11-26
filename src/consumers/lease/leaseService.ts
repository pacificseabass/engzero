import type { EmitResult, Engine } from "../../engine/engine.js";
import type { WriterId } from "../../engine/entry.js";
import {
  DEFAULT_HEARTBEAT_MS,
  DEFAULT_LEASE_TTL_MS,
  type LeaseState,
  holderAt,
  leaseTarget,
} from "./leaseRules.js";

export type LeaseOutcome = {
  /** True when the caller holds the resource after this call. */
  held: boolean;
  resource: string;
  /** Who holds the resource now, if anyone. */
  holder: WriterId | null;
  expiresAt: string | null;
  /** Why the request did not take effect, when it did not. */
  flags: string[];
};

/** A live lease, as `who` reports it. */
export type LiveLease = LeaseState & { holder: WriterId };

export type LeaseServiceOptions = {
  now?: () => Date;
  /** How often held leases are renewed. 0 turns automatic heartbeats off. */
  heartbeatMs?: number;
  ttlMs?: number;
};

type LeaseRow = {
  resource: string;
  holder: string;
  claimed_at: string;
  expires_at: string;
  last_heartbeat: string;
  ttl_ms: number;
};

/**
 * Leases on named resources. Ownership becomes data: who holds what, since
 * when, and until when, instead of a takeover negotiated in prose.
 *
 * Leases are advisory. A claim that loses is still recorded, and nothing
 * stops a write to a held resource; it is flagged where the write lands.
 */
export class LeaseService {
  private readonly now: () => Date;
  private readonly heartbeatMs: number;
  private readonly ttlMs: number;
  private readonly held = new Set<string>();
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly engine: Engine,
    options: LeaseServiceOptions = {},
  ) {
    this.now = options.now ?? (() => new Date());
    this.heartbeatMs = options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS;
    this.ttlMs = options.ttlMs ?? DEFAULT_LEASE_TTL_MS;
  }

  /**
   * Claim a resource. If someone else holds it, the result says who and
   * until when. While this process holds a lease it is renewed on a timer.
   */
  async claim(resource: string, options: { ttlMs?: number } = {}): Promise<LeaseOutcome> {
    const result = await this.engine.emit({
      target: leaseTarget(resource),
      kind: "claim",
      tier: "session",
      body: { ttlMs: options.ttlMs ?? this.ttlMs },
    });
    const outcome = await this.outcome(resource, result);
    if (outcome.held) {
      this.track(resource);
    }

    return outcome;
  }

  /** Renew a lease this session holds. */
  async heartbeat(resource: string): Promise<LeaseOutcome> {
    const result = await this.engine.emit({
      target: leaseTarget(resource),
      kind: "heartbeat",
      // Renewals are only needed until a snapshot has folded them in.
      tier: "ephemeral",
    });
    const outcome = await this.outcome(resource, result);
    if (!outcome.held) {
      this.untrack(resource);
    }

    return outcome;
  }

  async release(resource: string): Promise<LeaseOutcome> {
    const result = await this.engine.emit({
      target: leaseTarget(resource),
      kind: "release",
      tier: "session",
    });
    this.untrack(resource);

    return this.outcome(resource, result);
  }

  /** Hand a lease this session holds to another writer. */
  async transfer(resource: string, to: WriterId): Promise<LeaseOutcome> {
    const result = await this.engine.emit({
      target: leaseTarget(resource),
      kind: "transfer",
      tier: "session",
      body: { to },
    });
    this.untrack(resource);

    return this.outcome(resource, result);
  }

  async get(resource: string): Promise<LeaseState | null> {
    return (await this.engine.doc<LeaseState>(leaseTarget(resource))) ?? null;
  }

  /** Every lease that is live right now, with its last heartbeat. */
  async who(): Promise<LiveLease[]> {
    const rows = await this.engine.select<LeaseRow>(
      "SELECT resource, holder, claimed_at, expires_at, last_heartbeat, ttl_ms FROM leases " +
        "WHERE holder IS NOT NULL AND expires_at > ? ORDER BY resource",
      this.now().toISOString(),
    );

    return rows.map((row) => ({
      resource: row.resource,
      holder: row.holder,
      claimedAt: row.claimed_at,
      expiresAt: row.expires_at,
      lastHeartbeat: row.last_heartbeat,
      ttlMs: row.ttl_ms,
    }));
  }

  /** Stop renewing. Leases this session holds then run out at their TTL. */
  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    this.held.clear();
  }

  private async outcome(resource: string, result: EmitResult): Promise<LeaseOutcome> {
    const lease = await this.get(resource);
    const holder = holderAt(lease ?? undefined, result.entry.ts);

    return {
      held: holder === this.engine.writer,
      resource,
      holder,
      expiresAt: holder === null ? null : (lease?.expiresAt ?? null),
      flags: result.flags.map((flag) => flag.reason),
    };
  }

  private track(resource: string): void {
    this.held.add(resource);
    if (this.timer !== null || this.heartbeatMs <= 0) {
      return;
    }
    this.timer = setInterval(() => {
      for (const held of [...this.held]) {
        void this.heartbeat(held).catch(() => undefined);
      }
    }, this.heartbeatMs);
    // A process that has nothing left to do should still be able to exit.
    this.timer.unref();
  }

  private untrack(resource: string): void {
    this.held.delete(resource);
    if (this.held.size === 0 && this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

import { type FSWatcher, watch } from "node:fs";

import type { Engine, SyncResult } from "../engine.js";

export type SyncerOptions = {
  /** An explicit watch keeps the process alive until stopped. */
  keepAlive?: boolean;
  /** How often to look, whether or not anything was seen to change. */
  intervalMs?: number;
  /** Directory to watch so a change is picked up before the next interval. */
  watchDir?: string;
  /** How long after the last change in `watchDir` to wait before syncing. */
  settleMs?: number;
  /** Close segments on this machine idle for this long. 0 leaves them alone. */
  idleCloseMs?: number;
  /** Called after each pass that found something. */
  onSync?: (result: SyncResult) => void;
  onError?: (error: unknown) => void;
};

const DEFAULT_INTERVAL_MS = 2000;
const DEFAULT_SETTLE_MS = 200;
const DEFAULT_IDLE_CLOSE_MS = 30_000;

/**
 * Keeps a long-running process in step with the log directory: segments and
 * snapshots that arrive by file sync are folded in, entries other local
 * processes folded are announced, and segments abandoned by dead processes
 * are closed so they can travel.
 *
 * Everything it does is a pass of `Engine.sync`, which batches what arrived,
 * refolds once if any of it orders below what is already folded, adopts a
 * newer snapshot, and rebases this machine's stragglers.
 */
export class Syncer {
  private readonly intervalMs: number;
  private readonly settleMs: number;
  private readonly idleCloseMs: number;
  private timer: NodeJS.Timeout | null = null;
  private settle: NodeJS.Timeout | null = null;
  private watcher: FSWatcher | null = null;
  private running: Promise<void> | null = null;
  private again = false;

  constructor(
    private readonly engine: Engine,
    private readonly options: SyncerOptions = {},
  ) {
    this.intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.settleMs = options.settleMs ?? DEFAULT_SETTLE_MS;
    this.idleCloseMs = options.idleCloseMs ?? DEFAULT_IDLE_CLOSE_MS;
  }

  start(): void {
    if (this.timer !== null) {
      return;
    }
    this.timer = setInterval(() => void this.pass(), this.intervalMs);
    if (!this.options.keepAlive) {
      this.timer.unref();
    }

    if (this.options.watchDir !== undefined) {
      try {
        // Not every platform or filesystem can watch a tree. The interval
        // covers those: watching only makes a change show up sooner.
        this.watcher = watch(this.options.watchDir, { recursive: true }, () => this.changed());
        this.watcher.on("error", () => this.stopWatching());
        this.watcher.unref();
      } catch {
        this.watcher = null;
      }
    }
  }

  /** Run one pass now, or wait for the one in progress. */
  async pass(): Promise<void> {
    if (this.running !== null) {
      // Something may have arrived after the pass in progress looked.
      this.again = true;

      return this.running;
    }
    this.running = (async () => {
      do {
        this.again = false;
        try {
          if (this.idleCloseMs > 0) {
            await this.engine.tidy(this.idleCloseMs);
          }
          const result = await this.engine.sync();
          const polled = await this.engine.poll();
          const entries = result.entries + polled;
          if (entries > 0 || result.refolded || result.rebased > 0) {
            this.options.onSync?.({ ...result, entries });
          }
        } catch (error) {
          this.options.onError?.(error);
        }
      } while (this.again);
    })();
    try {
      await this.running;
    } finally {
      this.running = null;
    }
  }

  async stop(): Promise<void> {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.settle !== null) {
      clearTimeout(this.settle);
      this.settle = null;
    }
    this.stopWatching();
    await this.running?.catch(() => undefined);
  }

  /** File sync delivers a burst of files. Wait for it to settle, then sync once. */
  private changed(): void {
    if (this.settle !== null) {
      clearTimeout(this.settle);
    }
    this.settle = setTimeout(() => {
      this.settle = null;
      void this.pass();
    }, this.settleMs);
    this.settle.unref();
  }

  private stopWatching(): void {
    this.watcher?.close();
    this.watcher = null;
  }
}

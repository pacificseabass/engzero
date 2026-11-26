import { copyFile, mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative } from "node:path";

import type { Prng } from "../harness/prng.js";

/**
 * A stand-in for file sync between two machines' log directories, with the
 * behaviours that matter here: only finished files travel, deletions are
 * propagated, and delivery order is not guaranteed.
 */
export type Replica = {
  logDir: string;
  /** Files this machine has deleted, which sync passes on. */
  deleted: Set<string>;
};

export function replica(logDir: string): Replica {
  return { logDir, deleted: new Set() };
}

async function walk(dir: string, root = dir): Promise<string[]> {
  const files: string[] = [];
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return files;
  }
  for (const name of names) {
    const path = join(dir, name);
    if ((await stat(path)).isDirectory()) {
      files.push(...(await walk(path, root)));
    } else {
      files.push(relative(root, path));
    }
  }

  return files;
}

/** Files that sync would carry: closed segments and snapshots, not open segments or temp files. */
export async function syncable(logDir: string): Promise<string[]> {
  return (await walk(logDir)).filter(
    (file) => (file.endsWith(".ndjson") || file.endsWith(".snap")) && !file.includes(".tmp-"),
  );
}

/** Notice what a machine deleted since the last look, as a sync client would. */
export async function recordDeletions(machine: Replica, known: Set<string>): Promise<void> {
  const present = new Set(await syncable(machine.logDir));
  for (const file of known) {
    if (!present.has(file)) {
      machine.deleted.add(file);
    }
  }
  for (const file of present) {
    known.add(file);
  }
}

export type DeliveryOptions = {
  /** Deliver files in a shuffled order instead of sorted. */
  shuffle?: Prng;
  /** Deliver only these files this round. */
  only?: (file: string) => boolean;
};

/** Copy what `to` lacks from `from`, and apply `from`'s deletions. One direction. */
export async function deliver(from: Replica, to: Replica, options: DeliveryOptions = {}): Promise<string[]> {
  for (const file of from.deleted) {
    if (!to.deleted.has(file)) {
      to.deleted.add(file);
      await rm(join(to.logDir, file), { force: true });
    }
  }

  const have = new Set(await syncable(to.logDir));
  let files = (await syncable(from.logDir)).filter(
    (file) => !have.has(file) && !to.deleted.has(file) && (options.only?.(file) ?? true),
  );
  if (options.shuffle !== undefined) {
    const prng = options.shuffle;
    files = files
      .map((file) => ({ file, key: prng.next() }))
      .sort((a, b) => a.key - b.key)
      .map((item) => item.file);
  }
  for (const file of files) {
    await mkdir(dirname(join(to.logDir, file)), { recursive: true });
    await copyFile(join(from.logDir, file), join(to.logDir, file));
  }

  return files;
}

/** Both directions. */
export async function exchange(a: Replica, b: Replica, options: DeliveryOptions = {}): Promise<void> {
  await deliver(a, b, options);
  await deliver(b, a, options);
}

/** Deliver a file cut off part-way, as a copy in progress would look. */
export async function deliverPartial(
  from: Replica,
  to: Replica,
  file: string,
  fraction: number,
): Promise<void> {
  const contents = await readFile(join(from.logDir, file));
  await mkdir(dirname(join(to.logDir, file)), { recursive: true });
  await writeFile(join(to.logDir, file), contents.subarray(0, Math.floor(contents.length * fraction)));
}

/** Finish a partial delivery by writing the whole file. */
export async function deliverWhole(from: Replica, to: Replica, file: string): Promise<void> {
  await mkdir(dirname(join(to.logDir, file)), { recursive: true });
  await copyFile(join(from.logDir, file), join(to.logDir, file));
}

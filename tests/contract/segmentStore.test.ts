import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach } from "vitest";

import { FsSegmentStore } from "../../src/engine/segments/fsSegmentStore.js";
import { MemorySegmentStore } from "../helpers/memorySegmentStore.js";
import { describeSegmentStoreContract } from "./segmentStore.contract.js";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(tempDirs.map((path) => rm(path, { recursive: true, force: true })));
  tempDirs.length = 0;
});

describeSegmentStoreContract("memory", async () => new MemorySegmentStore());

describeSegmentStoreContract("filesystem", async () => {
  const dir = await mkdtemp(join(tmpdir(), "engzero-store-contract-"));
  tempDirs.push(dir);

  return new FsSegmentStore({ root: join(dir, "log"), host: "alpha" });
});

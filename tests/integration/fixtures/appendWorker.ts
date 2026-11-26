/**
 * Child process for the log concurrency and crash tests. Appends entries as
 * one writer and reports how many it wrote.
 *
 *   appendWorker <root> <lockDir> <host> <writer> <count> <keyPrefix>
 *
 * A count of 0 appends until the process is killed.
 */
import type { EntryDraft } from "../../../src/engine/log.js";
import { Log } from "../../../src/engine/log.js";
import { FsSegmentStore } from "../../../src/engine/segments/fsSegmentStore.js";

const [root, lockDir, host, writer, countArg, keyPrefix] = process.argv.slice(2);
if (!root || !lockDir || !host || !writer || !countArg || !keyPrefix) {
  throw new Error("usage: appendWorker <root> <lockDir> <host> <writer> <count> <keyPrefix>");
}

const count = Number(countArg);
const store = new FsSegmentStore({ root, lockDir, host, maxSegmentBytes: 64 * 1024 });
const log = new Log(store, writer);

function draft(index: number): EntryDraft {
  return {
    clock: index,
    parents: [],
    ts: new Date().toISOString(),
    kind: "note",
    target: "list/0",
    base: null,
    tier: "durable",
    private: false,
    idemKey: `${keyPrefix}-${index}`,
    cause: {},
    body: { text: `entry ${index} from ${keyPrefix}`, pad: "x".repeat(200) },
  };
}

let written = 0;
for (let index = 1; count === 0 || index <= count; index += 1) {
  const result = await log.append(draft(index));
  if (!result.duplicate) {
    written += 1;
  }
  if (index === 1) {
    // Tells the parent that appends are under way.
    process.stdout.write("started\n");
  }
}

await store.close();
process.stdout.write(`${JSON.stringify({ written })}\n`);

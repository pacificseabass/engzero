import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

const engineDir = fileURLToPath(new URL("../../src/engine/", import.meta.url));

async function sourceFiles(dir: string): Promise<string[]> {
  const files: string[] = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...(await sourceFiles(path)));
    } else if (entry.name.endsWith(".ts")) {
      files.push(path);
    }
  }

  return files;
}

/**
 * The engine knows entries, targets, rules and documents. What a change set,
 * a lease or a memory note is belongs to the consumers. This keeps that
 * boundary from eroding one convenient import at a time.
 */
describe("engine vocabulary", () => {
  it("does not mention consumer concepts", async () => {
    const banned = /change[-_ ]?set|\b(ledger|leases?|obsidian|vaults?)\b/i;
    const offenders: string[] = [];

    for (const path of await sourceFiles(engineDir)) {
      const lines = (await readFile(path, "utf8")).split("\n");
      lines.forEach((line, index) => {
        if (banned.test(line)) {
          offenders.push(`${path.slice(engineDir.length)}:${index + 1}: ${line.trim()}`);
        }
      });
    }

    expect(offenders).toEqual([]);
  });

  it("does not import from the consumers", async () => {
    const offenders: string[] = [];
    for (const path of await sourceFiles(engineDir)) {
      if (/from "[^"]*consumers\//.test(await readFile(path, "utf8"))) {
        offenders.push(path.slice(engineDir.length));
      }
    }

    expect(offenders).toEqual([]);
  });
});

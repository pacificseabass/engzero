import { createHash } from "node:crypto";

/**
 * A Bloom filter over entry ids. A snapshot carries one so that a machine
 * can tell "this parent was folded in and then dropped" from "this parent
 * has not arrived yet", without keeping every id it ever covered.
 *
 * It can say an id is present when it is not (about 1 in 100 at capacity),
 * and never the reverse.
 */
export type BloomFilter = {
  /** Bit array, base64. */
  bits: string;
  /** Number of bits. */
  size: number;
  /** Hash functions per id. */
  hashes: number;
  /** Ids added so far. */
  count: number;
  /** Ids this filter was sized for at the target false-positive rate. */
  capacity: number;
};

const TARGET_FALSE_POSITIVE_RATE = 0.01;
const MIN_CAPACITY = 1024;

export function createBloom(
  capacity: number,
  falsePositiveRate = TARGET_FALSE_POSITIVE_RATE,
): BloomFilter {
  const sized = Math.max(MIN_CAPACITY, Math.ceil(capacity));
  const size = Math.ceil((-sized * Math.log(falsePositiveRate)) / Math.LN2 ** 2);
  const hashes = Math.max(1, Math.round((size / sized) * Math.LN2));

  return {
    bits: Buffer.alloc(Math.ceil(size / 8)).toString("base64"),
    size,
    hashes,
    count: 0,
    capacity: sized,
  };
}

/** Two independent 32-bit hashes of an id, combined to give as many as needed. */
function positions(filter: Pick<BloomFilter, "size" | "hashes">, id: string): number[] {
  const digest = createHash("sha256").update(id).digest();
  const first = digest.readUInt32BE(0);
  // Odd, and kept unsigned: `|` alone would hand back a signed 32-bit value.
  const second = (digest.readUInt32BE(4) | 1) >>> 0;
  const found: number[] = [];
  for (let i = 0; i < filter.hashes; i += 1) {
    found.push((first + i * second) % filter.size);
  }

  return found;
}

/**
 * Add ids to a list of filters, returning a new list. When the newest filter
 * is full a larger one is started, because ids already added cannot be
 * rehashed: the entries behind them may be gone.
 */
export function bloomAdd(filters: readonly BloomFilter[], ids: Iterable<string>): BloomFilter[] {
  const result = filters.map((filter) => ({ ...filter }));
  let current = result[result.length - 1];
  let bits = current === undefined ? null : Buffer.from(current.bits, "base64");

  for (const id of ids) {
    if (current === undefined || bits === null || current.count >= current.capacity) {
      if (current !== undefined && bits !== null) {
        current.bits = bits.toString("base64");
      }
      current = createBloom(current === undefined ? MIN_CAPACITY : current.capacity * 2);
      bits = Buffer.from(current.bits, "base64");
      result.push(current);
    }
    for (const position of positions(current, id)) {
      bits[position >> 3] = (bits[position >> 3] as number) | (1 << (position & 7));
    }
    current.count += 1;
  }
  if (current !== undefined && bits !== null) {
    current.bits = bits.toString("base64");
  }

  return result;
}

/** A membership test over a list of filters, with the bit arrays decoded once. */
export function bloomMatcher(filters: readonly BloomFilter[]): (id: string) => boolean {
  const decoded = filters.map((filter) => ({ filter, bits: Buffer.from(filter.bits, "base64") }));

  return (id) =>
    decoded.some(({ filter, bits }) =>
      positions(filter, id).every(
        (position) => ((bits[position >> 3] as number) & (1 << (position & 7))) !== 0,
      ),
    );
}

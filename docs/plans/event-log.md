# Plan: engzero event log

Status: M0 to M4 implemented (2026-11-26), except the steps that need a person or a
release, reviewed commit by commit (2026-11-29) and merged to `main` (2026-11-30). The
first version that carries this work is the pre-release `0.2.0-alpha.0`. See "Where this
stands" below. The steps further down are the plan as written before the work; where the
build differs, the next three sections say how.

Implements `engzero-event-log-prd.md` (v0.3) and `engzero-event-log-design.md` (draft
2026-11-06). The milestones are the PRD's; this plan breaks each one into steps that can
merge on their own, and lists the points where the two documents disagree with each other
or with the code as it stands today.

M0 to M4 are planned in detail. M5 (memory) and M6 (cloud hub) are outlined only, because
the design defers both to their own design documents.

## Where this stands

| Step | State | Notes |
| :---- | :---- | :---- |
| M0 harness and CI | Done | Without the Python prototypes. See below. |
| M1a.1 to M1a.7 | Done | |
| M1a.8 | Code done | Versioned `0.2.0-alpha.0`. The week of dogfooding and the check against a real corpus at the evidence scale are still to do. |
| M1b.1 to M1b.3 | Done | |
| M1b.4 | Partly | README done. `setup` offers `--state-type log` but still defaults to `json`. No 0.2.0 release, no `.mcp.json`, site not touched. |
| M2.1 to M2.4 | Done | |
| M3.1 to M3.4 | Done | Automatic compaction is by cadence only. The 50 MB trigger is not implemented. |
| M4.1 to M4.3 | Done | |
| M4.4 | Doc done | `docs/sync-syncthing.md`. Nothing has been run against real Syncthing on two machines. |
| M4.5 | Not done | The JSON store is still there, on purpose. Removing it is a release decision for after the other machines have imported. |

Verification: `pnpm test` (583 tests; 535 before the review), `pnpm test:property` (the
oracle suite at the PRD's full ranges over 120 seeds) and `pnpm build` pass. CI runs all
three on pull requests and on `main`; its first run, on the merge to `main`, passed.

Not built: Git hooks as a reference consumer, MCP resources, latency percentiles in
`doctor`, and everything in M5 and M6.

## Built differently from the design

All eight recommendations under "Decisions to make first" were taken. Beyond those:

1. **No Python prototypes, so no separate reference model.** The fold, snapshot, prune
   and rebase logic was written once, as pure functions, first under `tests/harness` and
   then moved into `src/engine`. The oracle is a fold of the complete, unpruned log,
   compared with what each simulated machine holds. Five mutations were tried against
   it; it caught the three that change results.
2. **Snapshots keep every durable entry.** The design's snapshot carries state only, and
   pruning would then delete change-set history: an index rebuilt after a prune would
   have lost every event older than the retention window. Snapshots here carry the
   durable entries with the clock each was folded at. That is also what makes a refold
   under new rules possible after pruning.
3. **`tier` means what survives compaction.** Durable entries stay in snapshots.
   Session and ephemeral entries are dropped once covered, and a Bloom filter remembers
   that they were folded in. Ephemeral entries may be pruned without waiting out the
   retention window. Lease heartbeats are ephemeral; claims, releases and transfers are
   session tier.
4. **More than one snapshot can exist, and they merge.** The design keeps one snapshot
   and does not say what happens when two machines each take one while apart. Here every
   machine adopts the same one, chosen from file names alone (entries covered, then
   clock, then id), and the others are kept as archives whose entries are folded in
   until a later snapshot covers them. Durable history therefore survives two machines
   compacting independently, including the first sync of two machines that each imported
   their own `state.json`. Entries that are not durable can be lost in that one case.
5. **Rebase records are written by a per-machine system writer**, `engzero:sys@<host>`,
   and only for entries written on that machine. A session-scoped writer cannot rebase
   the entries of earlier sessions, which is what "the straggler rebases itself" would
   otherwise need. Rebase records from any snapshot are honoured; filtering them by
   snapshot lineage turned out to be unnecessary.
6. **No `sys/snapshot` entries.** Snapshot files replicate in the same directory as
   segments, so an entry announcing each one adds nothing.
7. **The importer writes one entry per old event**, on the target that carries its
   meaning. The design wrote status events twice, which would list them twice in every
   timeline. Idempotency keys include the change-set id, because bare event ids are six
   random characters and collide across change sets at this volume. State no event
   accounts for is added as marked entries, and a round-trip test compares every field.
8. **Consumer tables are `changesets` and `leases` only.** Events and validations are
   read from the entries table by scope and target, which is indexed in log order. A
   `scope_links` table lets a query by branch, pull request or ticket match every entry
   of a change set linked to it.
9. **`change-set show` pages validations as well as events**, so its payload does not
   grow with history.
10. **A writer's newest segment is never pruned**, because its next sequence number is
    recovered from it. That leaves one small file per past session.
11. **The git cause is reused for one second, not for the life of the process.** The
    design caches it per process. The MCP server and the sync watcher outlive a checkout
    or a commit, and would have stamped every later entry with the branch and commit they
    started on. Added after the review.

## After the review

The branch was reviewed commit by commit on 2026-11-29. The review added 48 commits,
`215dd99..3fbd50d`, and each names the commit it corrects. The sections above describe the
branch before the review; this one says what changed.

**The most serious finding.** Compaction could lose durable history. A sync tool could
replace a snapshot the engine had already cached; compaction trusted the file name, deleted
the last raw copy, and a fresh index could not recover the entry. Compaction now republishes
the complete snapshot before it deletes anything (`a10959a`).

**Other fixes, by area.**

- Segments and locks: a live lock could be taken over on age alone, a writer shared by two
  processes could give a later entry an earlier clock, and an invalid entry could reach
  disk.
- Projection: incremental apply and rebuild disagreed about an entry that names itself as
  its parent, and a stale segment scan could overwrite a write already acknowledged.
- Prune: a partly delivered segment that ended on a line boundary could be deleted.
- Importer and `doctor`: replaying a completed import on another machine wrote extra
  entries, and `doctor` could certify an import that was missing an event.
- SDK, MCP and CLI: a failed catch-up no longer lets an MCP tool write, and malformed
  optional fields in JSON input are rejected before the write.
- Leases: a renewal can no longer be shortened by a backward step of the wall clock.
- Sync: `sync watch` from the built CLI exited as soon as it printed that it was ready.

**What changed on disk and in the API.** The index schema is version 3 and the lock
directory holds `recovery.sqlite`. Both are local, and an existing index rebuilds itself.
The lease rule version is 2, so state folded under version 1 is folded again. The
replicated segment and snapshot layouts, entry id derivation, SDK signatures and CLI flags
are unchanged. Two behaviours differ: `emit` rejects when an asynchronous subscriber fails
after the entry is stored, and a change listener that tries a queued write on the same
engine gets an error.

**Open after the review.**

- Two machines that each import the same `state.json` before either sees the other will
  hold that history twice after they sync, because imported entry ids are scoped to the
  importing machine. `docs/sync-syncthing.md` says to import one machine at a time. This
  needs a design decision before a second machine joins.
- The reviewer disagrees with departure 1. The unpruned oracle shares ordering and fold
  code with the implementation, so a mistake common to both passes on both sides. A
  reference fold that shares no code with `src/engine` would close that gap.
- Two fixes rest partly on reasoning: two stale-lock reapers removing a replacement lock
  was not reproduced, and no power loss was induced between a snapshot rename and the
  deletion that follows it.
- The reviewer inspected all 21 commits and checked each finding against the tip, but did
  not read every diff line by line or confirm that every test fails when the behaviour it
  names breaks.

Known limits are kept current in `docs/sync-syncthing.md`.

## Ground rules for every step

- `pnpm test` and `pnpm build` are green at the end of each step, and `main` stays
  releasable. Steps M0.1 to M1a.5 only add code that nothing in the CLI reaches yet. The
  switch happens in M1a.6 behind `config.state.type: "log"`.
- Commits are signed off (`git commit -s`), as the DCO check requires.
- Nothing under `src/engine/` names change sets or the ledger. M1a.5 turns that PRD review
  gate into a test.
- Sizes: **S** is a small PR, **M** is one normal PR, **L** is a short series of PRs. The
  design's own guide is to split anything past about 1,500 lines.

## Decisions to make first

Each of these came up while checking the design against the repository. The recommendation
is what the steps below assume. If you choose differently, the named step changes.

1. **The Python prototypes are not in this repository.** M0 is defined as a port of
   `m4-prototypes/`, and the design calls the prototypes "the reference behavior" for
   rebase. Neither that directory nor `engzero-product-evidence.md` is in the repo or
   elsewhere under the home directory on this machine. *Recommendation:* copy the
   prototypes in (for example under `prototypes/m4/`) before M0.2. Without them, M0.2 is a
   fresh implementation of design §5.6 and nothing checks it against the earlier result.
   Note that "reproduces the Python result" can only mean the same outcome per scenario
   (diverges without rebase, converges with it), because a TypeScript PRNG will not draw
   the same timelines as Python's unless the timelines are exported as fixtures.
   *Needed by:* M0.2.

2. **An entry id that includes `seq` cannot be idempotent.** Design §4.1 derives the id
   from `(writer, seq, idemKey)`. But §5.2 checks for an existing id before `seq` is
   assigned, and a retry is given a new `seq` in any case, so the same `idemKey` produces
   a different id. The importer's "re-running imports nothing twice" depends on the same
   property. *Recommendation:* `id = sha256(writer, idemKey)[:20]`, with `seq` kept as an
   ordering field only. Related: PRD M1 says a forked session replaying 5 writes produces
   0 duplicates, while design §4.1 says a fork is a new writer whose entries are
   correctly distinct. I have assumed the design's reading, and M1b.1 tests "the same
   writer retrying 5 writes produces 0 duplicates." *Needed by:* M1a.1.

3. **One writer per process does not fit a CLI that runs one process per command.**
   Design §5.1 mints a writer id per process and treats two processes with the same id
   as `WriterCollisionError`. Every `engzero` call is its own process. Without
   `ENGZERO_SESSION`, each write creates a new writer directory and a new entry in every
   snapshot's `hwm` vector, which is thousands per month at the evidence volume. With it,
   an agent's parallel CLI calls share an id and collide. *Recommendation:* a writer is
   (client, session, host). Session comes from `ENGZERO_SESSION`, then from the harness
   (Claude Code sets `CLAUDE_CODE_SESSION_ID`, confirmed in this environment), then a
   fresh id. Processes that share a writer take a short exclusive lock on that writer's
   directory while appending. Appends by different writers stay lock-free, which is the
   property sync relies on. *Needed by:* M1a.1 and M1a.2.

4. **The clock rule as written sends every new target back to clock 1.** §5.2 sets
   `clock = 1 + max(parents, snapshot)`. An entry on a new target has no parents, so it
   gets clock 1 whenever it is written, and the §5.3 guard (clock below
   `last_applied_clock` marks the projection dirty) would force a refold for every new
   change set on a single machine. The design expects that path to be rare locally.
   *Recommendation:* also take the maximum over the highest clock the writer has applied,
   which is the usual Lamport rule. The stored clock stays deterministic for fold. Check
   this against the prototype in M0. *Needed by:* M0.2 and M1a.1.

5. **SQLite binding and the Node floor** (design open question 2). Checked on this
   machine: Node 24.18.1 loads `node:sqlite` without a warning, with SQLite 3.53.1, FTS5,
   JSON functions and WAL, and it works under vitest 5 with the installed `@types/node`.
   Node 22.22.2 loads it but prints an `ExperimentalWarning`. Node 20 does not have it.
   `.nvmrc` and the README already say Node 24, and `package.json` declares no `engines`.
   `better-sqlite3` needs an install script for its native binding, the README's install
   command uses `--ignore-scripts`, and pnpm 10 does not run dependency build scripts
   unless they are allow-listed. *Recommendation:* use `node:sqlite` and declare
   `"engines": { "node": ">=24" }`. This narrows design §1.3, which says Node 20 or later.
   *Needed by:* M0.1 and M1a.4.

6. **Segment rotation cannot meet the sync lag target.** §5.7 has the syncer skip `.open`
   segments and rotates at 1 MB or 24 h. A long-lived MCP session's writes would then not
   reach the other machine until rotation, against M4's "LAN lag under 5 s."
   *Recommendation:* also close a segment after about 2 s without a write and on process
   exit. Files stay immutable once sync can see them. *Needed by:* M1a.2, because it sets
   file naming and rotation.

7. **`tier` has no defined behaviour.** Entries carry `ephemeral | session | durable`,
   but neither document says what the engine does with the value. It first matters for
   heartbeats: one per minute per held lease is about 1,440 entries a day per lease.
   *Recommendation:* define tier as a retention class in M2 (ephemeral entries can be
   pruned as soon as a snapshot covers them, without waiting out the retention window)
   and emit heartbeats as ephemeral. *Needed by:* M2.2 and M3.2.

8. **The MCP plan's process model changes.** `docs/plans/mcp-server.md` builds the
   services on every tool call and adds an in-process mutex to protect `JsonStateStore`.
   On the log, the runtime owns a writer id and, from M2, a heartbeat timer, so the server
   needs one runtime for its lifetime. The mutex is no longer needed for correctness.
   *Recommendation:* amend that plan in M1b.3. *Needed by:* M1b.3.

## M0: Harness and CI

No product code changes. Acceptance (PRD): the divergence-then-fix result reproduces
across at least 3 seeds in under 10 s.

### M0.1 CI for tests and build (S)

- **Build:** `.github/workflows/ci.yml` running `pnpm install --frozen-lockfile`,
  `pnpm test` and `pnpm build` on pull requests and `main`, with Node from `.nvmrc`. Add
  `engines` to `package.json` (decision 5). Today the only workflow is the DCO check, and
  the PRD makes the oracle suite a merge gate.
- **Done when:** a pull request shows the test and build check next to DCO.

### M0.2 Simulation model (M)

- **Build:** `tests/harness/` with a seeded PRNG, a reference model of entry, fold,
  snapshot, prune and rebase (the port), an in-memory segment store behind a
  `SegmentStore` interface, simulated peers with offline windows, snapshot cadence and
  retention as parameters, and an unpruned oracle peer that sees every entry. No new
  dependency: the design specifies seeds, not a property-testing library.
- **Tests:** the model's own units (ordering key, hwm, Bloom filter membership).
- **Done when:** a scenario runs end to end for a given seed and prints each peer's
  state hash next to the oracle's.

### M0.3 Divergence, then fix (S)

- **Tests:** with pruning and no rebase, at least one peer differs from the oracle. With
  rebase, every peer equals the oracle and the conflict sets match. At least 3 seeds,
  under 10 s.
- **Done when:** M0 acceptance passes in CI.

## M1a: Log, fold, projection, ledger rules, import (0.2.0-alpha)

Acceptance (PRD M1, first half): delete the index and rebuild it identically; every §6.6
query under 50 ms on the imported corpus; `change-set show --last 20` returns 20 events;
the daemon's `created` to `executing` transition is recorded and flagged.

### M1a.1 Entry, writer identity, clock (S)

- **Build:** `src/engine/entry.ts` (type, validation, id derivation per decision 2),
  `writer.ts` (writer id format and minting per decision 3, `cause` capture through
  `git rev-parse` with a 200 ms budget, cached per process), `clock.ts` (Lamport clock per
  decision 4 and the `(clock, writer, seq)` ordering key). `WriterCollisionError` joins
  `src/util/errors.ts`.
- **Tests:** id derivation, clock assignment, ordering key, writer id round trip, `cause`
  capture outside a git repository.

### M1a.2 Segment store and log (L)

- **Build:** promote the `SegmentStore` interface to `src/engine/segments/`. Add
  `fsSegmentStore.ts`: NDJSON, `<seq>.ndjson.open` renamed on close, rotation by size, age
  and idle (decision 6), fsync, and truncation of a trailing partial line on the writer's
  next open. Directories are created `0700` and files `0600`, matching what the README
  promises for state today. Add `log.ts`: `append`, `read(since)`, seq recovery on open,
  the same-writer lock, and the idempotency lookup against the writer's own segments.
- **Tests:** a `SegmentStore` contract suite in `tests/contract/` run against the
  filesystem and in-memory stores; rotation and truncation units; chaos (kill a child
  process mid-write, reopen, no corrupt line); integration (two processes appending
  10,000 entries in total with no wrapper lock, zero lost, zero duplicate ids).

### M1a.3 Fold and rule registry (M)

- **Build:** `src/engine/fold/rules.ts` and `fold.ts`. A `RuleSet` declares its target
  prefix, its version, its `apply` step, and the projection tables it owns. That last
  part is how the engine stays free of ledger vocabulary: design §4.4 lists `changesets`,
  `cs_events`, `validations` and `leases` in the engine's schema, and here they are
  contributed by the consumers instead. `fold` follows §5.3, records conflicts and flags,
  and accepts a snapshot argument that stays `null` until M3.
- **Tests:** property tests that fold ignores duplicate entries and input order. The M0
  harness now drives `src/engine/fold` and compares it with the reference model.

### M1a.4 SQLite projection (L)

- **Build:** `src/engine/projection/` on `node:sqlite`. Engine tables are `entries`,
  `heads`, `conflicts`, `flags`, `writers`, `fts` and `meta`; rule sets register the rest.
  Includes incremental apply, the dirty flag and refold, `rebuild`, and the typed queries
  from PRD §6.6 (by change set, branch, PR, SHA, host, session, kind, time range, last N,
  since an entry, and text). Several processes share the index, so it opens in WAL mode
  with a busy timeout. An append succeeds once the segment write succeeds. On open, the
  projection compares `writers.last_seq` with the segments on disk and applies anything
  it missed. That catch-up scan also covers a crash between append and apply, and it is
  the loop M4's syncer runs.
- **Tests:** rebuild equals incremental apply on a full dump (the "delete the index"
  acceptance); query units; two processes sharing one index.

### M1a.5 Ledger rules (M)

- **Build:** `src/consumers/ledger/ledgerRules.ts` and `lifecycle.ts` with the
  `changesets`, `cs_events` and `validations` tables. Covers events, status, validations,
  plan, files, meta and `project/<id>` per design §5.4, with the flags `unknown-kind`,
  `off-lifecycle` and `after-terminal`. Kinds become open strings. The known lists move
  to one exported `as const` module, replacing the copies in
  `src/cli/commands/changeSet.ts:14-58` (this is also an unfinished Phase 0 item in the
  MCP plan).
- **Tests:** lifecycle flagging, including `created` to `executing` recorded and flagged;
  unknown kinds stored and listed; a guard test that fails if `src/engine/` mentions
  change sets or the ledger.

### M1a.6 Engine, services, runtime switch (L)

- **Build:** `src/engine/engine.ts` wiring log, fold and projection.
  `src/consumers/ledger/changeSetService.ts` with the method names of today's service,
  each mutation being one `emit`. `get` assembles a `ChangeSet` from the projection with
  events limited to the last N plus a count and cursor, which is the one visible change
  to the return shape. Project registration moves onto `project/<id>` entries. Note
  rendering is triggered by projection changes and still goes through `MarkdownWriter`,
  so the vault safety checks are unchanged. `state.type` accepts `"log"` and `state.path`
  becomes a directory holding `log/` (the only part that will be synced) and
  `index.sqlite` beside it. `createRuntime` picks the engine for `log` and keeps the
  existing `JsonStateStore` path, frozen, for `json`. The engine opens lazily, because
  `createRuntime` must not write files at construction and
  `tests/runtime/createRuntime.test.ts` asserts that.
- **Tests:** the cases in `tests/changeSets/changeSetService.test.ts` ported to the new
  service, with two intended differences (an off-lifecycle transition and a second close
  are recorded and flagged, not thrown); runtime tests for both state types.
- **Unchanged:** unknown project and change-set ids still throw. "The log never rejects"
  applies to `emit`, and a mistyped id is a loud failure, not a silent one.

### M1a.7 `state.json` importer (M)

- **Build:** `src/consumers/ledger/importStateJson.ts` and
  `engzero import state-json <path> [--host <name>]` per design §7: writer
  `import:<host>`, `idemKey` from the original `evt_`/`val_` ids, lesson extraction to
  `memory/<slug>` as `proposed`, and the `orphan-root` flag. Design §7 does not list
  `source`, `obsidianPath`, `reviewSummary`, `deploymentImpact`, `rollbackNotes`,
  `modelTrace` or `memoryUpdates`; they are carried in the `meta` body so the import is
  lossless. `doctor` compares counts between the source file and the projection.
- **Tests:** mapping units; a second run adds 0 entries; a round trip that imports a
  fixture, rebuilds each `ChangeSet` from the projection and compares it field by field
  with the source; two hosts importing the same change-set id merge under one prefix.

### M1a.8 Read surface, performance gate, alpha release (M)

- **Build:** `change-set show` defaults to `--last 20` with a cursor and an explicit
  `--all`; `engzero log query`; `engzero index rebuild`; the first `doctor` counters from
  design §8. Release `0.2.0-alpha.0` with `log` as an opt-in state type.
- **Tests:** a generated corpus at the evidence scale (87 change sets, 5,206 events) with
  every §6.6 query under 50 ms, and `show --json --last 20` under 10 KB.
- **Done when:** the primary machine has imported its `state.json` and run on the log for
  a week with no count mismatch in `doctor`, and the 50 ms check has been run once by
  hand against that real corpus.

## M1b: SDK, MCP server, JSON over stdin (0.2.0)

Acceptance (PRD M1, second half): SDK, MCP server and CLI-over-SDK ship; a retried
session produces no duplicates.

### M1b.1 SDK (M)

- **Build:** `src/sdk/index.ts` with `openEngzero`, `emit`, `query`, `read`, `history`,
  `subscribe`, `revert` and `changeSets` per design §6.1. The package currently exposes
  only `bin` and emits no type declarations, so add `exports` and `types` to
  `package.json` and `declaration: true` to `tsconfig.json`.
- **Tests:** the same writer retrying 5 writes produces 0 duplicates; `revert` flags when
  the head has moved; `subscribe` fires for writes made by another process.

### M1b.2 CLI over the SDK (M)

- **Build:** commands call the SDK. Every mutating command accepts `--json-stdin`. The
  closed-list check on event type and validation kind is removed, and an unknown kind
  prints a note instead of failing. `doctor` counts entries whose text shows shell damage
  (a literal `\n`, `$VAR`, unbalanced quotes) and points to stdin or MCP.
- **Tests:** `tests/cli/runtime.integration.test.ts` updated for the log backend, plus a
  stdin round trip with a body that would not survive shell quoting.

### M1b.3 MCP server (L)

- **Build:** `docs/plans/mcp-server.md` Phase 0 remainder (formatters into
  `src/cli/formatters.ts`, which is still an empty file, and `"mcp"` as a source) and
  Phase 1, with these changes: tools call the SDK; `change_set_set_status` returns flags
  in `structuredContent`; `log_query` is added; the server holds one runtime for its
  lifetime (decision 8). Adds `@modelcontextprotocol/server` and `zod`. The workspace's
  `minimumReleaseAge` of 7 days applies to both.
- **Tests:** per-tool units and the stdio end-to-end test from that plan, including the
  assertion that stdout carries only JSON-RPC frames.

### M1b.4 Release 0.2.0 (S)

- **Build:** `setup` writes `type: "log"` for new installs; README (log location, import,
  MCP registration); `.mcp.json` for dogfooding; the site's MCP card; `npm pack --dry-run`.
- **Optional:** Git hooks as a reference consumer (design open question 3), if there is
  slack. Not engine work.

## M2: Leases

Acceptance (PRD): two sessions claim one branch and the second is refused with the holder
shown; the holder stops heartbeating and the claim expires at TTL; a late write from the
expired holder lands as a flagged conflict.

### M2.1 Lease rules (M)

- **Build:** `src/consumers/lease/leaseRules.ts` and the `leases` table: `claim`,
  `heartbeat`, `release`, `transfer` per design §5.5, with expiry judged by entry `ts`.
- **Tests:** units over every ordering of claim, heartbeat, expiry, release and transfer;
  a property test, with leases added to the harness timelines, that each resource has at
  most one valid holder at every fold point.

### M2.2 Lease service and SDK calls (M)

- **Build:** `leaseService.ts` and SDK `claim`, `heartbeat`, `release`, `transfer`, `who`.
  A heartbeat timer runs while the session holds a lease and does not keep the process
  alive. Defaults are TTL 10 min and heartbeat 60 s (PRD open question 3). Tier semantics
  are settled here (decision 7).
- **Tests:** the acceptance scenario above under a fake clock.

### M2.3 Writes to a held resource (S)

- **Build:** the fold-time `writes-to-held-resource` flag. The ledger rule maps a target
  to its resource and reads the holder through the fold context, so the engine still
  knows nothing about either consumer. The flag shows in `change-set show`.
- **Tests:** a write by a non-holder is recorded and flagged; a write after expiry is not.

### M2.4 Surfaces (S)

- **Build:** `engzero who`, `engzero lease claim|release|transfer`, MCP
  `lease_claim/heartbeat/release/who`, the `doctor` warning for a writer silent for 24 h
  while holding a lease, and a README snippet for injecting `engzero who` at session
  start (the PRD's mitigation for leases being ignored).

## M3: Snapshot, prune, rebase

Acceptance (PRD): oracle equivalence holds with pruning across offline windows of 1 to 120
days, cadence 1 to 14, retention 7 to 60, at least 100 seeds; no peer prunes an entry no
snapshot has seen; one rebase record per straggler per snapshot.

### M3.1 Snapshot (M)

- **Build:** `src/engine/snapshot.ts`: the Bloom filter, `take()`, the gzip NDJSON file
  under `__snapshot__/`, and the `sys/snapshot` entry. Fold starts from a snapshot and
  skips entries at or below `hwm`. `index rebuild` uses it as a fast path. A
  `rulesVersion` mismatch forces a refold from empty and a new snapshot.
- **Tests:** Bloom false-positive rate near 1 %; `fold(log)` equals
  `fold(snapshot + rest)` with no pruning.

### M3.2 Prune (S)

- **Build:** `src/engine/prune.ts` with the retention and `hwm` gate. Segments are
  immutable, so prune deletes a whole closed segment once every entry in it is removable.
- **Tests:** a property test that no peer prunes an entry its snapshot has not subsumed.

### M3.3 Rebase (L)

- **Build:** `src/engine/rebase.ts`: straggler detection, the `sys/rebase` entry with its
  idempotency key, the mapping and transitive descendant bump, the pre-pass in fold, and
  `lostParents` with the `unknown-parent` flag.
- **Tests:** the descendant bump terminates; one rebase per straggler per snapshot when
  the straggler syncs with two peers; chaos (kill after the rebase write, before fold).

### M3.4 Full oracle suite and `compact` (M)

- **Build:** the harness at the PRD's full parameter ranges. If it outgrows the default
  run, split it into `pnpm test:property` and run both in CI. Add `engzero compact` and
  automatic compaction (7 days or 50 MB) with a config opt-out (design open question 4).
- **Done when:** the suite is green at 100 seeds and is a required check.

## M4: Sync on the local network (0.3.0)

Acceptance (PRD): two machines edit the same change set offline for an hour and reconnect
with no loss; concurrent edits to one target produce exactly one callout; a machine away
45 days rejoins per M3; LAN lag under 5 s.

### M4.1 Syncer (M)

- **Build:** `src/engine/sync/syncer.ts`, a poll and `fs.watch` loop over the M1a.4
  catch-up scan. It batches newly closed segments, refolds once per batch when any clock
  is below the applied frontier, triggers rebase, records conflicts, and notifies
  `subscribe`. The contract suite gains snapshot listing.

### M4.2 Conflict callouts and `sync status` (M)

- **Build:** a conflicts section in the change-set note template with a batch view above
  a threshold, and `engzero sync status` (last seq seen and applied per writer, newest
  snapshot).
- **Tests:** concurrent same-target edits render exactly one callout; rendering is
  deterministic.

### M4.3 Simulated replication and chaos (M)

- **Tests:** two daemons on one host with an rsync loop standing in for Syncthing;
  segments delivered out of order and twice; a partial segment present during fold; a
  pruned segment's deletion arriving before the snapshot that justifies it. Syncthing
  replicates deletions, so one peer's prune reaches the others.

### M4.4 Syncthing and the second machine (M)

- **Build:** `docs/sync-syncthing.md`: share only `log/`, keep `index.sqlite` out of the
  shared folder, and set the folder's watcher delay low enough for the 5 s target (check
  the installed Syncthing's default, which I believe is 10 s). The second machine joins
  by importing its own `state.json` with `--host` and then syncing.
- **Done when:** the PRD's M4 acceptance list has been run by hand on two machines and
  recorded.

### M4.5 Retire the JSON store, release 0.3.0 (S)

- **Build:** delete `src/state/`, `src/changeSets/`, `tests/state/` and
  `tests/helpers/inMemoryStateStore.ts`. A config with `state.type: "json"` fails with a
  message pointing at `engzero import state-json`. Update the README and site.

## After M4

- **M5: memory rules, promote, vault projection, `engzero edit`.** Needs its own design.
  M1a.7 already writes the imported lessons as `proposed` memory entries with their
  promote link, so M5 starts with data to fold.
- **M6: cloud hub.** Needs its own design and is gated on privacy tagging and the
  redacted projection. The `SegmentStore` contract suite from M1a.2 is the conformance
  test for the new backends.

## Still open, not blocking

- Writer granularity for Codex across context compactions (PRD open question 1). The
  design recommends one writer per session with `cause.compactionEpoch`; M1a.1 follows
  that.
- Whether `private` entries render in the local vault (design open question 5). The
  design recommends rendering locally; revisit at M6.

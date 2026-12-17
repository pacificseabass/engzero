# Changelog

## 0.2.0-alpha.1 (2026-12-16)

A pre-release, published under the `alpha` tag. `npm install engzero` still gives 0.1.1.
Install this one by its version:

```sh
npm install --global --ignore-scripts engzero@0.2.0-alpha.1
```

It carries everything listed under 0.2.0-alpha.0 below, plus these fixes.

### Fixed

- `engzero setup` now uses the values of `--config` and `--default-project`. It ignored
  both and asked for them anyway.
- `engzero setup` now fails with a clear error when its input ends before every question
  is answered. It used to exit 0 without writing a config.

## 0.2.0-alpha.0 (2026-11-30)

Tagged in Git but not published to npm. Its changes first reach npm in 0.2.0-alpha.1.

### If you stay on `state.json`

Nothing needs to change. This version reads and writes the same file as 0.1.1, and 0.1.1
can still read and write the file afterwards. Two things behave differently:

- An event type or validation kind outside the built-in list is now recorded. 0.1.1
  refused it. Status changes are still checked against the lifecycle.
- `engzero doctor` prints where state lives, and says the event log is available.

### Added

- **Event log state store**, opt-in with `state.type: "log"` or `engzero setup
  --state-type log`. State is an append-only log of entries instead of one file that is
  rewritten on every change. Every entry records who wrote it and from where. Nothing is
  refused: an unknown kind or an out-of-order status change is recorded and flagged.
- **`engzero import state-json <path>`** brings an existing `state.json` into the log
  without changing the file. Running it again writes nothing. `engzero doctor --state-json
  <path>` compares the file with the log.
- **Paged reads.** On the log, `engzero change-set show` returns the last 20 events with a
  cursor (`--last`, `--all`, `--cursor`).
- **`engzero log query`** finds entries by change set, branch, pull request, commit, host,
  session, kind, time and text. `engzero log emit` writes one entry.
- **`--json-stdin`** on every `project` and `change-set` command that writes, on both
  stores, so text reaches the ledger without passing through shell quoting.
- **Leases**: `engzero who` and `engzero lease claim|heartbeat|release|transfer` record
  who holds a branch, a change set or anything else with a name. They are advisory.
- **Compaction**: `engzero compact`, and automatic compaction about once a week.
- **More than one machine**: `engzero sync`, `sync watch` and `sync status` fold in what
  other machines wrote to a shared `log/` directory. See
  [docs/sync-syncthing.md](docs/sync-syncthing.md).
- **MCP server**: `engzero mcp serve` offers the ledger to an agent as tools over stdio.
- **Library**: `import { openEngzero } from "engzero"`, with type declarations.
- **`engzero index rebuild`** throws the local index away and rebuilds it from the log.

`log`, `index`, `who`, `lease`, `compact` and `sync` need the log store, and say so when
state is a `state.json` file. The MCP server offers its lease tools only on the log store.

### Changed

- `package.json` now declares Node 24 or later in `engines`. The README already asked for
  it, and the event log needs it for `node:sqlite`.
- Two new runtime dependencies: `@modelcontextprotocol/server` and `zod`.

### Before you rely on the event log

- It has not yet been used as anyone's working store. Keep the `state.json` you import
  from.
- Compaction runs by default. About once a week it takes a snapshot, then deletes raw
  log files that the snapshot covers and that are more than 30 days old. Change-set
  history is kept in the snapshot. To compact only when asked, set
  `state.compaction.auto: false`; `engzero compact --keep-segments` deletes nothing.
- Sharing a log between machines has been tested with simulated machines only, not with
  Syncthing on real ones. Import existing `state.json` files one machine at a time and let
  each import finish syncing before the next. Two machines that import the same file
  before either sees the other end up with that history twice.
- The MCP server has been driven by tests and by a client library, not yet by an agent
  harness.
- Entries that are not durable, such as lease heartbeats, can be lost when two groups of
  machines compact separately and then merge. Change-set history is not affected.

### Not in this release

The size trigger for automatic compaction, Git hooks, and MCP resources.

## 0.1.1

Local project and change-set ledger on a single `state.json`.

# 3ng0 Agent Runtime

MVP 1 establishes the local memory and change-set ledger for 3ng0.

This scaffold follows the technical spec for:

- vault registration
- project capsules
- change-set lifecycle records
- Markdown memory notes
- JSON-backed machine state

## Getting started

3ng0 uses the `engzero` npm package and CLI. With [nvm](https://github.com/nvm-sh/nvm)
installed, install the reviewed release under Node 24 (no `sudo` needed):

```sh
nvm install 24
nvm use 24
npm install --global --ignore-scripts engzero@0.1.1
engzero --version
```

Create a dedicated vault, then run setup. Enter `demo` for the default project
ID and press Enter to accept the other defaults. Setup creates your config
without overwriting an existing one.

```sh
mkdir -p "$HOME/Obsidian/agent-vault"
engzero setup --vault-path "$HOME/Obsidian/agent-vault"
engzero vault check
```

Register a project and record your first piece of work:

```sh
engzero project init demo --name "My first project"
engzero change-set create --project demo --goal "Try 3ng0"
engzero change-set list --project demo
```

Open the vault folder in Obsidian to see notes under `04-Projects` and
`02-Change-Sets`. This release provides a local project and change-set ledger.
Config lives at `~/.config/engzero/config.yaml`; state defaults to
`~/.local/share/engzero/state.json`. Use `engzero --help` or
`engzero change-set --help` to explore more commands.

## Event log (opt-in)

Everything in this section is in the `0.2.0-alpha.0` pre-release and is not in 0.1.1.
Install the pre-release by its version:

```sh
npm install --global --ignore-scripts engzero@0.2.0-alpha.0
```

It is a pre-release because the event log is new. It is tested and has been reviewed, but
it has not yet been used as anyone's working store. With the default `state.json` store
the pre-release reads and writes the same file as 0.1.1, and importing into the log does
not change that file. [CHANGELOG.md](CHANGELOG.md) lists what is new and what to know
before relying on it.

State can live in an append-only event log instead of a single `state.json`. A
write then costs one entry, not a rewrite of the file. Every entry records who
wrote it and from where, reads are paged, and nothing is refused: an unknown
event kind or an out-of-order status change is recorded and flagged.

Opt in by setting the state store in `~/.config/engzero/config.yaml`, or pass
`--state-type log` to `engzero setup` on a new install:

```yaml
state:
  type: "log"
  path: "~/.local/share/engzero"
```

The directory holds `log/` (the entries, and the only part meant to be synced
between machines), `index.sqlite` (a local index that can be deleted and is
rebuilt from the log) and `locks/`. The event log needs Node 24.

Bring an existing `state.json` across once. Running it again writes nothing:

```sh
engzero import state-json ~/.local/share/engzero/state.json
engzero doctor --state-json ~/.local/share/engzero/state.json
```

Reading is paged, so a long change set no longer returns its whole history:

```sh
engzero change-set show <id>                 # the last 20 events
engzero change-set show <id> --last 5
engzero log query --change-set <id> --kind decision
engzero log query --pr 8912 --last 20        # one pull request, across change sets
engzero index rebuild                        # throw the index away and refold
```

### Compaction

The log compacts itself. About once a week, as a command exits, it takes a
snapshot of everything folded so far and deletes raw segments the snapshot
covers once they are 30 days old. Change-set history is kept in the snapshot,
so nothing readable is lost, and the index still rebuilds from what remains.

```sh
engzero compact                       # take a snapshot now
engzero compact --keep-segments       # snapshot, delete nothing
engzero sync status                   # which snapshot, and whether any writer is behind
```

To change the schedule, or compact only when asked:

```yaml
state:
  type: "log"
  compaction:
    auto: true
    cadence_days: 7
    retention_days: 30
```

### More than one machine

Every machine keeps the whole log, and replication is copying files: share the
`log/` directory with Syncthing (or anything else that copies files and
propagates deletions) and each machine folds in what the others wrote. Work
continues offline, and a machine that was away for weeks rejoins without loss.
See [docs/sync-syncthing.md](docs/sync-syncthing.md) for setup and what to
expect.

```sh
engzero sync watch      # stay running and fold in changes as they arrive
engzero sync status
```

### Leases

Ownership of a branch, a change set or anything else with a name is recorded
instead of being negotiated in notes. A claim lasts ten minutes unless it is
renewed, and the MCP server renews the leases a session holds while it runs.

```sh
engzero who                               # who holds what right now
engzero lease claim branch/feature-x      # exits 1 and says who, if someone else holds it
engzero lease transfer branch/feature-x claude:<session>@<host>
engzero lease release branch/feature-x
```

Leases are advisory. A write to a change set whose `cs/<id>` or branch someone
else holds still goes through, and shows up flagged `writes-to-held-resource`
in `change-set show`. To put the current holders in front of an agent at the
start of every session, add `engzero who` to the harness's session-start hook.

### Writing without shell quoting

Text passed as a shell argument is at the mercy of the shell. Every `project`
and `change-set` command that writes also reads its values as one JSON object
on stdin, which is the recommended way to pass anything longer than a word:

```sh
echo '{"message": "He said \"no\" and $HOME stayed as written", "type": "decision"}' \
  | engzero change-set event <id> --json-stdin
```

Add `"idemKey"` to make a retry a no-op, and `"cause": {"actionTs": "..."}` to
record when something happened if that is not now. `engzero doctor` counts
entries whose text looks mangled by a shell.

### MCP server

The same operations are available to an agent as tools over stdio. This is the
primary write path for agents: values travel as values, and each session
writes as one identified writer.

```sh
claude mcp add engzero -- engzero mcp serve
```

### Library

```ts
import { openEngzero } from "engzero";

const ez = await openEngzero({ client: "daemon:sync", session: "nightly" });
await ez.changeSets.appendEvent(id, { type: "note", message: "pushed" });
await ez.close();
```

## File safety

Vault writes reject symlinks in note paths and files with multiple hard links.
The configured vault root may itself be a symlink. Keep the vault and its parent
directories under trusted ownership: these checks are not an operating-system
sandbox against another process concurrently replacing directories.

On POSIX systems, state and setup config files are written with owner-only
permissions (`0600`), and newly created parent directories use `0700`. The
event log's segments and index are created the same way. Saving
state or forcing config setup also replaces older file permissions. Existing
parent directories retain their permissions, including custom shared locations.

## Development and packaging

`pnpm build` recreates the generated `dist` directory. Packing or publishing also
runs this clean build through `prepack`. The npm archive includes only `dist`,
the package manifest, README, licence, and notice; local settings, source, tests,
and the website are excluded. Inspect the archive with `npm pack --dry-run`
before publishing a new version.

Publish a pre-release with `npm publish --tag alpha`, so that `npm install engzero`
keeps giving the last stable release.

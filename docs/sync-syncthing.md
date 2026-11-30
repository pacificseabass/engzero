# Syncing the event log between machines with Syncthing

engzero does not sync anything itself. Each machine keeps the whole log, and the log is
built so that copying files between machines is all replication needs: every writer
appends only under its own directory, closed segments never change, and folding the
same set of files gives the same state everywhere. Any tool that copies files and
propagates deletions will do. This page uses Syncthing.

This setup has been exercised in tests with a stand-in for file sync (out-of-order and
repeated delivery, partial files, deletions arriving before the snapshot that explains
them). It has not yet been run against real Syncthing on two machines. The checklist at
the end is for that.

## What to share

With `state.type: "log"`, the state directory (by default `~/.local/share/engzero`)
holds three things:

| Path | Share it? | Why |
| :---- | :---- | :---- |
| `log/` | Yes | The entries and snapshots. The source of truth. |
| `index.sqlite` (and `-wal`, `-shm`) | No | A local index derived from `log/`. SQLite files do not survive file sync, and each machine rebuilds its own. |
| `locks/` | No | Short-lived locks between processes on one machine. |

Share **only `log/`**. It is a sibling of the other two, so sharing that one directory
keeps them out without any ignore rule.

## Setup

1. On every machine, set `state.type: "log"` in `~/.config/engzero/config.yaml` and run
   any command once so `log/` exists.
2. In Syncthing, add `~/.local/share/engzero/log` as a folder on each machine, type
   **Send & Receive**, and share it with the others.
3. Put this in `log/.stignore` on each machine:

   ```
   *.ndjson.open
   *.tmp-*
   ```

   A `.ndjson.open` file is a segment still being written. Other machines ignore open
   segments in any case; not syncing them saves copying a file that is still changing.
   It is renamed to `.ndjson` when its writer closes it, and travels then.
4. Leave **Ignore Delete** off. Compaction deletes segments a snapshot covers, and that
   deletion is meant to reach the other machines.
5. For changes to show up within a few seconds on the local network, lower the folder's
   watcher delay (`fsWatcherDelayS` under the folder's advanced settings). I believe the
   default is 10 seconds; check your version. One second is a reasonable value.

6. Import existing `state.json` files one machine at a time. Before importing the next
   file, wait for Syncthing to finish copying the previous import and run `engzero sync`
   on the receiving machine. Use the name of the machine the file came from:

   ```sh
   engzero import state-json ~/.local/share/engzero/state.json --host "$(hostname)"
   ```

   Importing the second and third machines after the first is safe. Events both files
   share are imported once, and change sets only one machine had are flagged
   `orphan-root` for you to look over.

## Keeping a machine current

A machine folds in what Syncthing delivered whenever an engzero command runs. On a
machine that should stay current without anyone running a command (an always-on box
rendering vault notes, say), run the watcher:

```sh
engzero sync watch
```

It folds in new files as they land, re-renders the notes they affect, and closes
segments left open by processes that died so their entries can travel. `engzero mcp
serve` does the same for as long as an agent session is connected.

`engzero sync status` shows which snapshot the index folds from and whether any
writer's entries are waiting to be applied.

## What to expect

- **Offline is normal.** A machine that was away writes its own segments. When it
  comes back, both sides fold in what the other wrote.
- **Two edits to the same thing.** If two machines set a change set's status without
  seeing each other, both writes are kept. The one that orders later is in effect, and
  the change set's note carries one callout until someone writes the status again.
  Appended events never conflict.
- **A long absence.** If the others compacted while a machine was away, its own
  unsynced entries are given positions after the snapshot when it returns. This takes
  one extra `sys/rebase` entry per return and needs no action.
- **Leases are advisory across machines.** Two machines offline from each other can
  both claim the same branch. After sync the earlier claim in log order holds and the
  other is flagged.
- **Remote reach.** Syncthing over Tailscale works the same way. engzero has nothing to
  configure for it.

## Known limits

- One small segment stays behind for every writer, however old, because a writer's
  next sequence number is recovered from its newest segment. A writer is a session, so
  this is one small file per past session.
- Entries that are not durable (lease heartbeats, and session-tier entries past the
  retention window) are dropped at compaction. If two groups of machines compact
  independently for longer than the retention window and then merge, those entries
  from the side whose snapshot is not adopted are gone. Change-set history is durable
  and is not affected.
- A copy tool that writes files in place, instead of writing a temporary file and
  renaming it as Syncthing does, can expose a half-written segment. engzero folds complete lines as they arrive. Each sync checks the size
  of closed segments, including copies that previously stopped at a line boundary.

## Acceptance checklist (to run on two real machines)

From the PRD's M4. Record the result of each.

- [ ] Both machines edit the same change set while disconnected for an hour, then
      reconnect. No event is missing on either side.
- [ ] Both set its status while disconnected. After reconnecting, the note shows exactly
      one conflict callout, on both machines, and it clears when the status is set again.
- [ ] One machine stays off for 45 days while the other keeps working and compacts.
      On return, its offline entries appear on both, and `engzero log query --target
      sys/rebase` shows one record.
- [ ] With both on the local network, an event written on one appears in
      `engzero change-set show` on the other within 5 seconds.
- [ ] `engzero doctor` reports no unknown-parent flags and no unreadable lines on
      either machine afterwards.

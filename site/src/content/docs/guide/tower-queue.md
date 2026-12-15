---
title: Review a tower queue
description: Set old events aside without deleting them or sending them to a run.
---

An unanswered event stays in the workspace queue after 24 hours. At 1,000 waiting events or 2,000 including parked events, the tower refuses new events instead of dropping the oldest. Retry a refused send after the queue has room. A due follow-up waits for room and retries automatically.

## Why a tower can still take a request after it refuses a notice

The tower reserves the last 100 places for requests and due follow-ups.
At 900 waiting events or 1,900 including parked events, it refuses notices that need another place, even quiet notices.
Events a run has taken still count until they leave the queue.
In `server.log`, look for `reserved` to see which limit the tower reached.
The refusal does not remove an event or give the sender a receipt.

The tower checks a notice’s key, sender, full text, note and delivery ID before it treats the notice as a retry.
A retry of a parked or quarantined notice does not wake a run.
For periodic capacity readings (`stale`, `under`, `silent`), up to 32 consecutive identical readings of the same kind for the same session or device can share a queue entry.
The entry keeps each key and time in order, and the run sees the count and the last reading’s time.
The tower adds no readings while a run has the entry or an offer to take it.
If the head tower leaves the same quiet notice again in an empty workspace, it renews the copy’s 24 hours without changing its contents.
The server logs `queue-notice` with `duplicate` for a retry or `coalesced` for a reading added to an entry, without the message text.

## What the server sets aside after a crash

When a workspace tower comes out of a crash loop, the server checks that the old run ended and saves the unresolved queue before it releases the hold.
That includes requests received during the hold, even seconds ago.
If a new message from the boss releases the hold, it goes into the queue **after** the snapshot.
Retry alone does not replay the old requests. The next new event can wake a run.
The head tower, teammate inboxes and other workspaces continue independently.

On startup, including the first start after an upgrade, the server checks the last local run before the first wake.
If the previous server recorded a crash or timeout after the run claimed its work, the new server sets the backlog aside, including requests received after the crash.
A live run can still reconnect. If it dies before reconnecting and leaves a waiting backlog, the server sets that backlog aside too.
An ordinary transient failure with only the run’s own work to retry keeps its usual retry rules.
If the server recorded that no other work was waiting when the run ended, later requests stay in the queue even if the server restarts before the next run.
An event the server returned for retry still waits its turn, and a parked event stays parked.

The server keeps the old run’s record until its process exits, even if 50 more teammate runs finish.
The server leaves parked events alone and waits for outstanding tool calls to settle or reach their grace limit.
If the record goes missing or the server cannot verify the process, ownership or the snapshot, that workspace stays on hold.

Use the preview below to see `unresolved`, the automatic batches still awaiting review.
Each batch has a `snapshot` and a list of `rows`. The originals and the run’s claim evidence stay in the batch folder.
An interrupted move leaves `pending`; the server resumes the same list on restart and never adds later arrivals to it.
Use the offline restore below to put copies on the parked list.
Older servers do not understand the pending list. Do not downgrade with a move or restore in progress.
An upgrade cannot recover events an earlier version already deleted or undo work it already sent.

## Choose the events

Run the CLI from the installed package folder, as the local owner, with the same state folder and Herdr socket as the sb server. Replace `wA` with the workspace ID. This command reads one workspace tower, never the head tower.

```sh
node dist/server/cli.mjs queue --workspace wA --dry-run
```

`rows` lists eligible events by ID, sequence, kind, time, byte count and SHA-256. It omits message text and senders. `skipped` counts events left alone, including the current tower’s parked events and those a run took or settled. An unfinished run or uncertain ownership can block the whole operation.

You can preview and quarantine a closed tower’s queue before reopening it. Herdr can reuse a workspace ID. When a new tower opens, it keeps any files last written more than 24 hours before the opening out of both its waiting and parked lists. The local owner can still select those events here. The 24-hour limit does not apply to a restart of the same service.

To select fewer events, preview again with `--ids ID,ID` and use the new `snapshot` and the same `--ids` on quarantine. Without `--ids`, quarantine selects all the eligible rows in that preview. A null snapshot means there is nothing to move.

## Quarantine or restore

Arrange an explicit sb server stop and wait for its process to exit. This affects all workspaces in that server. If the tower opened or closed after the preview, preview again. Do not disable tower services to stop the server: disabling them purges the queues. The queue command never stops or starts the server itself.

```sh
node dist/server/cli.mjs queue --workspace wA --quarantine SNAPSHOT
```

Replace `SNAPSHOT` with the exact value from the preview. If a selected event changed, preview again. Later arrivals stay in the queue. The originals go into `tower/wA/quarantine/SNAPSHOT/` in the server slot and stay there, including after restoration. No run receives them on restart.

To return that batch to the parked list, stop the server and verify which workspace now has that ID. You can restore after reopening the tower, but only in the original workspace folder. The current tower will be able to see the review copies.

```sh
node dist/server/cli.mjs queue --workspace wA --restore SNAPSHOT
```

Restore needs room for the entire batch. It creates review copies once. Only **Deliver again** puts a copy back in the waiting queue.

If either operation stops halfway, run `--dry-run` to see `pending` and `snapshot`. Repeat that operation with the same snapshot. The whole batch stays out of runs until the operation finishes. If verification fails, preserve the files for inspection.

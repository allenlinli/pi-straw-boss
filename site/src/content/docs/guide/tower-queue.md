---
title: Review a tower queue
description: Set old events aside without deleting them or sending them to a run.
---

An unanswered event stays in the workspace queue after 24 hours. At 1,000 waiting events or 2,000 including parked events, the tower refuses new events instead of dropping the oldest. Retry a refused send after the queue has room. A due follow-up waits for room and retries automatically.

## Choose the events

Run the CLI from the installed package folder, as the local owner, with the same state folder and Herdr socket as the sb server. Replace `wA` with the workspace ID. This command reads one workspace tower, never the head tower.

```sh
node dist/server/cli.mjs queue --workspace wA --dry-run
```

`rows` lists eligible events by ID, sequence, kind, time, byte count and SHA-256. It omits message text and senders. `skipped` counts events left alone, including parked events and those a run took or settled. An unfinished run or uncertain ownership can block the whole operation.

To select fewer events, preview again with `--ids ID,ID` and use the new `snapshot` and the same `--ids` on quarantine. Without `--ids`, quarantine selects all the eligible rows in that preview. A null snapshot means there is nothing to move.

## Quarantine or restore

Arrange an explicit sb server stop and wait for its process to exit. This affects all workspaces in that server. Closing the tower or disabling the service can remove its ownership record and prevent recovery. The queue command never stops or starts the server itself.

```sh
node dist/server/cli.mjs queue --workspace wA --quarantine SNAPSHOT
```

Replace `SNAPSHOT` with the exact value from the preview. If a selected event changed, preview again. Later arrivals stay in the queue. The originals go into `tower/wA/quarantine/SNAPSHOT/` in the server slot and stay there, including after restoration. No run receives them on restart.

To return that batch to the parked list, with the same server stopped and the same tower identity:

```sh
node dist/server/cli.mjs queue --workspace wA --restore SNAPSHOT
```

Restore needs room for the entire batch. It creates review copies once. Only **Deliver again** puts a copy back in the waiting queue.

If either operation stops halfway, run `--dry-run` to see `pending` and `snapshot`. Repeat that operation with the same snapshot. The whole batch stays out of runs until the operation finishes. If verification fails, preserve the files for inspection.

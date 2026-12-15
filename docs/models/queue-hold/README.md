# Workspace queue recovery

The local operator previews two events, moves them to quarantine and later restores parked copies. A sender can add an unrelated event. The server can restart between any two durable writes. A retry resumes from those files, not from a new selection.

`Checked` requires a new preview if the bytes or ownership changed. `Retained` forbids losing an original or a later arrival to age, capacity or a whole-queue move. `NoReplay` forbids a restart offering an event after quarantine begins, including during restore.

| Configuration | States | Result |
| --- | ---: | --- |
| [Small](check/small/chart.mmd) | 9 | [All three rules hold](check/small/report.md) without failures. |
| [Full](check/full/chart.mmd) | 20 | [All three rules hold](check/full/report.md) with changes, arrivals and restarts. |
| Without Check | 36 | `Checked` breaks: change a row, then begin. |
| Without Exact | 27 | `Retained` breaks: append, begin, then sweep the new row away. |
| Without Fence | 36 | `NoReplay` breaks: restart before moving the first row. |
| Without Park | 26 | `NoReplay` breaks: restart after writing the first review copy. |
| Without Keep | 40 | `Retained` breaks as soon as expiry or pressure removes a row. |

Run `node docs/models/queue-hold/check.mjs node_modules/queue-hold-check` from the checkout with the statechart skill installed. Use a fresh output directory. Each negative control must fail its check.

`Begin` publishes the pending file. `Move` renames an original and `Park` writes a review copy. `Finish` and `Publish` rename the pending file into the batch folder. The model assumes one offline writer and atomic renames. It does not check filesystem permissions, the lock, the hash function, capacity arithmetic or delivery receipts. See `tests/queue-hold.test.ts` and `tests/towerstore.test.ts` for the corresponding store and CLI checks.

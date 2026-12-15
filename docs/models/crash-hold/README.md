# A workspace tower after a crash

The server confirms that the old run has ended, saves the list of unresolved events, then moves the originals one at a time.
A sender can add an event after the server accepts new work.
The server can restart between writes.
It must not offer an old event, lose an original or include the new event in the old snapshot.

| Check | States | Result |
| --- | ---: | --- |
| [Small](check/small/chart.mmd) | 8 | [All four rules hold](check/small/report.md) without a restart. |
| [Full](check/full/chart.mmd) | 20 | [All four rules hold](check/full/report.md) across a restart. |
| Previous startup / without Before | 39 | `NoReplay` fails: the server can wake a run immediately after confirming the exit. |
| Without Exit | 33 | `Confirmed` fails: the server takes a snapshot while the old run might still own the queue. |
| Without Once | 31 | `Exact` fails: a restart after a new arrival takes a second snapshot. |
| Without Pending | 39 | `NoReplay` fails: a restart offers the first original before the server moves it. |
| Without Keep | 10 | `Review` fails: the first move loses the original. |

Run `node docs/models/crash-hold/check.mjs node_modules/crash-hold-check` with the statechart skill and a fresh output directory.
The script checks both sizes and expects each negative control to fail.
The charts omit steps that leave the label unchanged, including new arrivals and successful restarts.
`Exit` represents the outcome of a process check, not the check itself.
The model assumes one server writer and atomic renames. It does not model permissions, queue contents, acknowledgements, the timing of retries or another workspace.
See `tests/crash-hold.test.ts`, `tests/server-tower-runs.test.ts` and the [offline queue model](../queue-hold/README.md).

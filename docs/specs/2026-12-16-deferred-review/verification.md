# Review dispatch and waits

| Requirement | Evidence | Result |
| --- | --- | --- |
| Pairing and notes start no reviewer; first request wakes owner | `thread-e2e.test.ts`: the owner received the revision through the broker. The host deferred the early call, then started one reviewer. Its first wait returned the earlier note and request. | pass |
| Duplicate, cancelled, uncertain and interrupted launches | `threadgate.test.ts`, `threads.test.ts`, `thread-e2e.test.ts`: concurrent claims had one winner. A confirmed refusal allowed a retry. Withdrawal before dispatch prevented the start. Recovery found a recorded start or exit even without an acknowledgement. | pass |
| Wrong waits, both arrival orders, one repeat alert | `threadgate.test.ts`: the worker returned immediately before review. After review or a repair, only the next actor returned. Retries, notes and a restart did not multiply the alert. | pass |
| Test activity, stale sockets and missing children remain distinct | `threadgate.test.ts`, `server-socket.test.ts`, `holdpoll.test.ts`: a queued test was not a review request. Neither an expired hold nor an aborted connection counted as a waiting peer. | pass |
| Labels, message delivery, repair and closure | `thread-e2e.test.ts`, `threads.test.ts`, `twin.test.ts`: the display named the waiting worker and the main's next action. A live pair completed two repairs. The round and time limits still closed abandoned threads. The manuals matched. | pass |

At `1806283d`, `npm run test:one -- tests/threadgate.test.ts` failed all seven original cases. The worker's wait stayed pending before it had asked for review.
The isolated development run with the implementation through `ab18c8be` passed 147 tests. It used a fake broker, a real control socket and an instrumented launch tool. It did not open a real pane.

```sh
npm run test:one -- tests/threads.test.ts tests/threadgate.test.ts tests/thread-e2e.test.ts tests/server-socket.test.ts tests/just-in-time.test.ts tests/host-surface.test.ts tests/host-brief-checks.test.ts tests/host-run-end.test.ts tests/holdpoll.test.ts tests/tools-budget.test.ts tests/ledger.test.ts tests/preflight.test.ts tests/twin.test.ts
```

The [launch chart](../../../src/review/flow.mmd) covers the durable claim, not the turn or closure. The server derives those from the posts. `threadgate.test.ts` checks every state and event pair, the chart and the single writer in `moveLaunch`.

# Return a review wait when the member's own monitor ends

Status: approved

Approved at: 2026-12-17 (Taipei)

Approved from: 「監控工作消失不應該乾等」「五分鐘後查一次（建議）」.

## Who gets control

A worker can wait after asking for review.
A reviewer can wait after requesting a repair.
If one of the caller's own background monitors ends, `thread_wait` returns control to that caller so it can check the result.
The peer keeps working or waiting as before.
Before the first review request, the worker still gets immediate guidance.
The existing rule for two members waiting on each other still applies.

Only consider monitors started in this pi session since its last start, switch or reload.
A job may span several agent runs.
The run in which the terminal event arrives can report it, even if an earlier run started the monitor.
No matching by command, task title, thread name or a monitor number from another session.

## When to return

- A matching `monitor:finished` with status `completed`, `error` or `stopped` is a terminal event for the monitor. This does not establish that a stopped process has exited.
- During a wait, return at the next single server reply, even an empty reply, or request timeout. Do not start another hold. The normal hold is 45 seconds and the request timeout is 55 seconds. These are protocol intervals, not wall-clock guarantees under suspension.
- If the event is already pending, check for posts, closure and turn guidance without entering a long hold. Report it even after the monitor list drops the record.
- **Missing event:** if a known monitor has gone five minutes without `monitor:started`, `monitor:output` or `monitor:signal` and has no terminal event, return once at the next such boundary with “status unknown; check the original job”. Use the last event observed locally, not a timestamp supplied by the command. Apply this check only inside `thread_wait`, once per monitor lifetime. A quiet job may still be running. Later activity does not rearm this prompt. A terminal event still gets its own notice and takes precedence over a pending unknown status.
- No known monitor means no new wake. A normal progress note or queue heartbeat alone never ends a legitimate wait. Do not change command timeouts or watch the session on a new schedule.

Deliver addressed posts, closure and turn guidance first, with any pending monitor notices in the same response.
At the tool deadline include pending notices in the usual deadline response.
A notice ends this invocation, without extending it or changing the thread deadlines.
A subsequent call has its usual allowance and starts from the existing review cursor.
A notice alone changes neither the turn nor the invalid-wait count.

## Delivery and recovery

Group concurrent notices, once per kind per monitor, across the caller's waits.
Only a successful tool return consumes the notices it includes.
An aborted or rejected call leaves them pending for another wait in the same run.
Discard undelivered notices when that run settles, and clear all local tracking on session switch, shutdown or reload.
An ordinary `onDone` message may still arrive after the run settles.
It refers to the same execution, not a second run.
Do not send another pi message, start an agent or write to the verification ledger.

Show the monitor ID and observed status, plus the exit code or stop reason if available.
Omit command text, output and command-reported outcomes.
An absent code, an empty list or a stop request alone leaves the command result unknown.
The caller checks for a live process, the original receipt, matching logs or the verification witness for that job and revision.
A nonzero exit code does not rule out side effects.
If the process may still be running, or the result or side effects remain uncertain, escalate to the owner without rerunning.
Even after reconciliation, a retry needs the existing authority and a reason to repeat the work.
Reporting to the owner grants no permission.

## Acceptance

Run `npm run test:one -- tests/thread-monitor.test.ts` to repeat the [eight cases](decision.md) on a controlled clock with the real notification queue.
All four note cases must return guidance immediately.
In all four review cases the wait must return the matching terminal status by the next server boundary without a peer reply.
Also test the reviewer after a repair request with no unread post, a previous run's job, exit before waiting, concurrent replies, both deadlines, abort and retry of the wait, duplicate events, stops without exit codes and session changes.
For a missing event, check a quiet live command, a queue heartbeat, an absent result, one reminder only, a later terminal event and the no-monitor case.
Verify the peer, review cursor, authority, charges and number of executions are unchanged.
This change covers a member's active review wait only; it does not replace the monitor provider or start a turn for an idle session.

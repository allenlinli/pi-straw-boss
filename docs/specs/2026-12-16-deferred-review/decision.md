# Start a reviewer when there is work to review

A main pairs two roles so the worker can request review and the reviewer can ask for repairs directly.
Today a worker can post a progress note while checks are queued, then wait for the reviewer, who is waiting for the first review request.
The pair needs a next actor even when neither child has received a message.

| Question | Answer | Basis | Status |
| --- | --- | --- | --- |
| When is a reviewer needed? | The first valid review request, not a note, a timer or a pairing. | User requested deferred starts and wait labels. | confirmed |
| Who launches it? | Notify the owning main; it uses the existing subagent tool, with the normal guards and no second user prompt. | Preserve launch authority and child identity. | grounded |
| Who hears about repeated invalid waits? | Guide the next actor immediately. On a second distinct invalid wait in the same turn, even by one party alone, alert the main once without closing. | Preserve agent discretion. | confirmed |
| Can a reviewer be replaced? | A failed attempt with no child may retry. A confirmed exit before verdict blocks the old thread. Only a new pairing can replace the reviewer. | Existing [thread closure](../../../src/server/threads.ts). | grounded |
| Which waits count? | Live waits for posts within one review thread. Queue time, test execution and ordinary waits on external events are separate. | The pair has a typed protocol; waiting labels alone cannot prove a cycle. | grounded |

This change neither cancels commands nor changes machine load limits, permissions or the review verdict policy.

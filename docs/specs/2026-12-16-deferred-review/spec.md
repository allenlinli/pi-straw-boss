# Review on demand and identify who acts next

Status: approved

Approved at: 2026-12-17 (Taipei)

Approved from: 「按這份規格實作（建議）」, confirming launch on review and one owner alert on a repeated invalid wait without closing.

## Start and recovery

`boss_pair` reserves names, not processes. Start the worker first.
Before the worker posts `review`, a launch attempt for the paired reviewer returns a deferred result with the reason and next actor. It creates no child, pane, capacity ticket or run charge.
A `note` is progress, never a request for review.
The first `review` makes the owning main eligible to launch the reviewer through its usual guarded `subagent` path. Notify the main promptly, including when it is idle. The user does not have to intervene.
The main supplies the brief and checks the current thread, owner, revision and authorization. The reviewer gets the request even if the post predates its start.
Only one reviewer may start per pairing, including across repeated delivery, concurrent calls, restarts and repair rounds. A failed attempt confirmed not to have started a child may retry. Once a started reviewer is confirmed to have ended without a verdict, retain the existing blocked closure. A replacement requires a fresh pairing by the main, not an automatic replay.
Recover undelivered requests from the open thread; a delivery receipt is not proof of launch. If launch is uncertain, reconcile before retrying. Show an unresolved request to the owner rather than silently abandoning it.
A withdrawn, superseded or closed request cannot authorize a late launch. Use existing cancellation and close authority. Keep unrelated launches and already running pairs working.

## Waits

Deliver unread addressed posts and closure before deciding whether a new wait is useful.
Before the first review, return a worker's request to wait for the reviewer immediately: the worker must finish verification or send the review request.
A pending check uses its own completion signal. A thread timeout, a missing monitor or a queue heartbeat says nothing about the check's outcome.
After `review`, the reviewer acts next, or the main must launch it. After `fix`, the worker acts next. Notes do not transfer the turn.
If both members would wait for a post with no message pending, return the next actor's wait immediately, whichever member registered first. Leave the other wait intact.
Ignore disconnected, aborted and stale waits. Tests, CI, capacity waits and missing children do not establish a two-party cycle.
The first invalid wait returns guidance to the responsible actor. The second distinct invalid wait on that same turn also alerts the owner once, even if the reviewer has never started. Retransmission of the same call does not count. Notes and polling do not reset the alert; a valid review or fix starts a new turn. Do not close the thread for repeating a wait. Keep existing expiry and repair limits. Never manufacture approval, a repair, a cancellation or a new verification run.
Show the thread, waiting party, reason, elapsed wait and next actor in tool progress and thread summaries. Distinguish not yet requested, awaiting launch, running and closed. Unknown activity remains unknown.

## Acceptance

Replay an empty thread and the observed sequence: worker posts a note while a test queues, worker waits, reviewer waits for review. The worker gets immediate guidance, without advancing the two-hour expiry clock. Test an already running reviewer as well as a deferred one.
Exercise both arrival orders, disconnected callers, an active check with no mutual wait, failed delivery, an owner restart, duplicate launch attempts, cancellation before launch, repair and final approval. Assert visible labels, one owner alert on repeated unilateral waits, a single reviewer start across redeliveries and no automatic replacement after confirmed exit.
Use the isolated harness behind [thread tests](../../../tests/threads.test.ts) and [end-to-end tests](../../../tests/thread-e2e.test.ts). Keep message routing, authorization, repair limits and deadline coverage when replacing old expectations of simultaneous waits and no initial owner notification.

Status: approved
Approved at: 2026-12-16 (Taipei)
Approved from: User selected “按規格實作（建議）” after reviewing the pi command, confirmation, handoff and retry behavior.

# Two ways to wrap up in pi

See [decisions](decision.md) and the existing [wrap rules](../../how-it-works.md#wrapping-up-an-idle-main).

## 1. Choose the destination

`/boss wrap` in the current main's pi prompt offers two choices using pi's standard terminal selector: save to the local backlog or leave in this conversation.
`/boss wrap save [summary]` and `/boss wrap leave [summary]` select the same actions directly, with Tab completion.
The command needs no model turn and no typed summary: when omitted, use a neutral wrap-up line identifying the mode and the number of unfinished items, never a claim that the work passed.
Unknown modes show usage without acting; cancelling a choice or declining confirmation leaves the session open.
A user command during a running agent turn refuses without interrupting it.

The `boss_wrap` tool takes the same explicit `mode` (`save` or `leave`) with its existing required `summary`.
Use either new mode only at the user's request; no idle or automatic choice for unfinished work.
The menu and the explicit command choose a mode; neither by itself replaces the existing wrap approval.
In manual mode both the command and tool show one local confirmation listing the destination, affected todos and any unclaimed posts requiring approval.
In auto mode or on an unattended device the existing automatic approval still applies, except when unclaimed posts require a person.
A refusal or Escape stays a refusal even if auto mode changes during the prompt.
The explicit tool mode expresses the agent's request, not proof of a user action or a new permission.
A tool call without a mode retains today's behavior: open todos block ordinary wrap, and `backlog: "preview"` and its token still cover waiting work only.
Reject `mode` combined with `backlog`.
With no unfinished todos, either explicit mode reports and closes normally without creating a backlog or requiring a move.

## 2. Decide what can close

Read all pending and in-progress items on the current pi branch, including items past the board's display limit.
A personal todo is local work owned by this main, including work it planned for a child that is no longer running.
Use the existing ownership and scope checks: pool claims, dispatches, train work, restricted reach, other projects and unresolved external handoffs must not disappear under either choice.
Use the same project root as `storeDirFor(cwd)`, so worktrees of that project share the backlog.
Use recorded claims, train and reach metadata, child activity, handoff records and the current branch's [owed replies](../../../src/owed/main.ts), not guesses from todo text or an owner label.
An ordinary wait on someone else's answer is still a personal todo; a live child, an unanswered request in the owed list or work already assigned elsewhere blocks wrap.
If any item is ineligible or ownership is uncertain, explain the blocker locally and leave the whole batch in place.
Keep the role, device, pending message, active work, approval and pool-post checks in [wrapup](../../../src/wrapup.ts) and [wrapflow](../../../src/pool/wrapflow.ts).
Never stop a process, return a claim or clear a wait to make wrap possible.

## 3. Save to the project

Use the existing [local backlog](../../../src/pool/backlog.ts) and Ledger move receipt for the whole eligible list, including ready, partially done, waiting and dependent work.
Keep progress, checks, evidence, deadlines, wait reasons and internal dependencies; translate links within the batch to their destination IDs.
Retain the existing move restrictions on invalid or crossing dependencies; name the blocker rather than dropping an edge.
The local records are not claimable and do not create a remote ticket, an offer or a new run.
Verify every destination and the exact source move before reporting or closing.
On partial failure keep the session open, identify what was saved, and let the same request reuse matching records; reject conflicts without overwriting them.
Reuse the existing [destination identity and conflict checks](../../../src/pool/backlogstore.ts): original session and todo UID within the project, exact saved content, same summary and source snapshot for a move retry.
If two of three rows were saved before interruption, reuse those unchanged rows; a changed unsaved third row needs a fresh preview under the same approval rules.
Changed saved rows block the move.
On a retry after a committed move, recover the original batch and count from its Ledger move and verify the receipt; do not treat that batch as an empty list or save it twice.
Use the recovered count when rebuilding the default summary.

## 4. Leave in the conversation

Close without writing the unfinished todos to ttt, the work pool, another session or a remote tracker.
Do not move, complete, delete or rewrite them, create a new copy, or schedule a continuation.
Reopening the same pi session and branch shows the original todo IDs, statuses, dependencies and evidence.
Leave needs no backlog writer; it does need an authoritative readable list.
Already posted items and prior completed moves keep their existing lifecycle.
If a current open item already has a partial save in the local backlog, refuse leave and identify the unfinished transfer for recovery; do not erase or recreate the destination.

## 5. Report and close

Before acting, recheck the session, current branch contents, project, running work and approval conditions, including changes while the prompt was open.
A changed plan needs a new decision; no fallback from save to leave or vice versa.
Report the summary, destination and count through the existing milestone and opener path; only save may include the existing local receipt IDs.
Keep task text, evidence and private waits out of generated reports.
An explicitly supplied summary follows the existing one-paragraph, 800-character rule and goes to the tower and opener as supplied after whitespace normalization.
If the tower refuses the milestone or a message arrives during saving, leave the session open and report whether a save already committed.
Retry a refused milestone under normal approval, preserving the verified save count.
If the milestone was accepted but closing failed, state that it was sent and suggest the existing close-only command after resolving the blocker; never automatically resend the milestone or repeat the move.
On success clear the board line and close only this session's pane as today.

## Acceptance

Exercise both entries on the same mixed list, an empty list, protected work, a running child, cancellation, a changed snapshot, interrupted save and retry, and reopening after leave.
Check existing ordinary and waiting-only calls, visibility, terminal completion, and one successful wrap per request.
Use the repository's isolated test runner, quick checks, a real pi command registration and Ledger probe in isolation, and the integration gate on the final candidate.

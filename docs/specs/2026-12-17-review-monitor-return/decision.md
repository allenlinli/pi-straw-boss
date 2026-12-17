# When a check ends during a review

A worker sends a review request and waits for the reviewer.
Its own background check exits before the reviewer answers.
The worker needs the result even if the reviewer has nothing to say yet.
The same problem can affect a reviewer waiting for a repair.

The request was 「監控工作消失不應該乾等」.
The [review rules](../2026-12-16-deferred-review/spec.md) already return the worker's wait before the first request.
They leave a legitimate wait open after the request.

## What the replay showed

The isolated replay used the installed pi-loop-monitor 0.2.8, the pi event bus, the sb thread tools at `b7a5302f`, real shell exits and a controlled clock.
It supplied the pi session hooks, held the agent active during the tool call and advanced each server hold by 45 seconds.

| Last post | Completion prompt | Exit codes | Result before the agent settled |
| --- | --- | --- | --- |
| Progress note | Present or absent | 0, 7 | All four calls returned guidance immediately. |
| Review request | Present | 0, 7 | Both completion events fired, but neither reached the agent during the wait. |
| Review request | Absent | 0, 7 | Neither exit scheduled a completion message. |

The monitor list lost the finished entries after 15 minutes.
All four waits after a review request reached the 50-minute limit in the replay.
With a completion prompt, the agent received the exit code when the harness signalled `agent_settled`.
These observations do not establish the exit code of the original missing check.

## Decisions

| Question | Answer | Basis | Status |
| --- | --- | --- | --- |
| Who should see the interruption? | The member waiting in the pi session that ran the monitor. | A check belongs to that session, not to the other member. | grounded |
| What should return control? | A terminal event for that member's own monitor, even without a completion prompt. | The ordinary prompt can wait for the very call it needs to interrupt. | grounded |
| What if no terminal event arrives? | During a review wait, prompt once per monitor after five minutes of silence. Report the status as unknown. | 「五分鐘後查一次（建議）」. A quiet command might still be running. | confirmed |
| Does a missing record justify another run? | No. Look for the original receipt, a matching witness or a verified result. Escalate if the outcome or side effects remain uncertain. | The list loses both successes and failures. | grounded |
| Who can authorize a retry? | The original permission rules still apply. Neither a notice nor an escalation grants permission. | No change to authority. | confirmed |
| Does this change who acts next? | No. Only the existing thread protocol changes the turn. | Approved review rules. | confirmed |
| What changes outside the wait? | Nothing. Keep the current monitor provider, its delivery rules and the permissions of each session. | Scope of the incident and the existing public events. | grounded |

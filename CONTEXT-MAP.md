# Straw Boss context map

A subagent can finish a task and still have a live pi session.
Use the question a change answers to decide where its rule belongs.

| Question | Owner |
|---|---|
| Which run produced this result? May the host dispatch the review now? | [Dispatch](docs/contexts/dispatch/CONTEXT.md) |
| Which session owns the work? What is it doing? May the server type a tower command into this pane now? | [Coordination](docs/contexts/coordination/CONTEXT.md) |
| Should the page raise an alert, show activity, or keep a conversation open? Should the composer let the user send a message now? | [Attention](docs/contexts/attention/CONTEXT.md) |

## How the contexts meet

**Dispatch to coordination.** A launch associates a run with its parent.
Coordination combines the record of that run with observations about the session and its children to report activity.
A missing pane alone cannot supply a successful [run result](src/host/run-end.ts).

**Coordination to attention.** The [snapshot](src/net.ts) describes a subagent as the page sees it.
Alongside the activity mark (`mark`), the snapshot reports two flags derived from the [subagent row](src/netdata.ts):

- `control` means the session has a matching pane running pi.
- `ended` means coordination treats the subagent as finished for display.
  It can reflect a recorded completion, a missing pane, or a pane that no longer runs pi.
  It does not establish that dispatch received a result.

Attention marks the unit's [alert](gui/alerts.ts) closed if `ended` is true or `control` is false.
For example, an interactive subagent can have both flags set: its alert is closed, but its [channel](gui/scene.ts) can stay live.
The [composer](gui/composer.ts) checks separately whether the page is online, the channel is live, the unit has control, and the agent is not waiting for an answer before allowing a message.
A displayed activity mark grants no permission to operate a terminal.

## Where the terminal fits

Straw Boss runs pi.
A terminal adapter translates observations about places and processes, and carries out requested terminal operations.
The adapter does not decide who owns a task or when to retry a review.
For example, the terminal reports the foreground processes.
Coordination owns the [tower's typing gate](src/server/typegate.ts), the only place that decides whether the server may type the tower prompt command into a standing pane.
A [headless run](src/server/runkids.ts) has no pane to inspect.

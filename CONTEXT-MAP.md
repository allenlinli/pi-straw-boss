# Straw Boss context map

A subagent can finish a task and still have a live pi session.
Use the question a change answers to decide where its rule belongs.

| Question | Owner |
|---|---|
| Which run produced this result? May the host dispatch the review now? | [Dispatch](docs/contexts/dispatch/CONTEXT.md) |
| Which session owns the work? What is it doing? May the server type a tower command into this pane now? | [Coordination](docs/contexts/coordination/CONTEXT.md) |
| Should the page raise an alert, show activity, or keep a conversation open? | [Attention](docs/contexts/attention/CONTEXT.md) |

## How the contexts meet

**Dispatch to coordination.** A launch associates a run with its parent.
Coordination combines the record of that run with observations about the session and its children to report activity.
A missing pane alone cannot supply a successful [run result](src/host/run-end.ts).

**Coordination to attention.** For a subagent, the [snapshot](src/net.ts) reports activity (`mark`), whether the run ended (`ended`), and whether a pi pane still backs the session (`control`).
When a run ends, the page can clear its [alert](gui/alerts.ts) while the [channel](gui/scene.ts) stays open.
Even with a pane and an open channel, the [composer](gui/composer.ts) blocks sending while the page is offline or the agent is waiting for an answer.
A displayed activity mark grants no permission to operate a terminal.

## Where the terminal fits

Straw Boss runs pi.
A terminal adapter translates observations about places and processes, and carries out requested terminal operations.
The adapter does not decide who owns a task or when to retry a review.
For example, the terminal reports the foreground processes.
Coordination owns the [tower's typing gate](src/server/typegate.ts), the only place that decides whether the server may type the tower prompt command into a standing pane.
A [headless run](src/server/runkids.ts) has no pane to inspect.

# Straw Boss context map

A subagent can finish a task and still have a live pi session.
Use the question a change answers to decide where its rule belongs.

| Question | Owner |
|---|---|
| Which run produced this result? May the host dispatch the review now? | [Dispatch](docs/contexts/dispatch/CONTEXT.md) |
| Which session is responsible for the work? What is it doing? Is the tower still in its own seat? | [Coordination](docs/contexts/coordination/CONTEXT.md) |
| Should the page raise an alert, show activity, or keep a conversation open? | [Attention](docs/contexts/attention/CONTEXT.md) |

## How the contexts meet

**Dispatch to coordination.** A launch associates a run with its parent.
Coordination combines the record of that run with observations about the session and its children to report activity.
A missing pane alone cannot supply a successful [run result](src/host/run-end.ts).

**Coordination to attention.** The [snapshot](src/net.ts) carries activity, whether a run ended, and whether its session can still take input as separate facts.
The page can clear a finished alert while keeping the conversation open.
A displayed activity mark grants no permission to operate a terminal.

## Where the terminal fits

Straw Boss runs pi.
A terminal adapter translates observations about places and processes, and carries out requested terminal operations.
The adapter does not decide who owns a task or when to retry a review.
For example, the terminal reports the foreground processes; the [tower's typing gate](src/server/typegate.ts) decides whether the server may type into a standing pane.
A [headless run](src/server/runkids.ts) has no pane to inspect.

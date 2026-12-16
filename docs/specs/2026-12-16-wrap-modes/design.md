# One wrap flow, two entry points

[The approved behavior](spec.md) changes the disposition of unfinished work, not who may close a main.

## Boundaries

- Let `src/boss.ts` parse and complete `wrap` inside the existing `/boss` command. The bare form uses pi's native selector. Reject a busy user invocation before presenting choices.
- Route the command and the `boss_wrap` registration through the same `src/wrapup.ts` entry and `src/pool/wrapflow.ts` approval and finish sequence. Keep ordinary and legacy preview/token parameters distinct from explicit save/leave. Reuse the current wrap accounting; a preview is not an execution.
- Plan against the current Ledger branch, actual project root, ownership facts and owed replies. Inspect the whole list, not a board projection. Recheck the decision after user interaction and across asynchronous boundaries. Treat an aborted prompt as cancellation.
- Save extends the existing backlog plan to accept ready personal work only on explicit save. Keep the stable destination UID, content match, verification, source move and recovery in `backlog.ts` and `backlogstore.ts`. The Ledger owns source writes.
- Leave reads current facts and checks for an unfinished transfer without starting a move or initializing a store. Send no generated task content. Report and close through the current milestone path.

## Alternative

A second command that exports todos and calls `/boss close` would need its own recovery, approval and reporting rules.
It would also miss changes between the export and closing.
Use the existing flow and its receipt instead.

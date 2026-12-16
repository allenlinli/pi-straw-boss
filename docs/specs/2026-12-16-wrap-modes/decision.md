# Where unfinished work goes when a main wraps up

The user can finish a pi session with unfinished personal todos, either saving them for later in the project or leaving them in the conversation.
The main agent and the person at the pi prompt use the same wrap-up rules.

| Question | Answer | Basis | Status |
|---|---|---|---|
| Who can start this? | The user at the pi prompt and the eligible main through `boss_wrap`. | User, 2026-12-16: two wrap modes and a pi command. | confirmed |
| What does save include? | All unfinished personal todos, including ready work, in this project's local ttt backlog. | User selected all unfinished personal work, including dependencies and evidence. | confirmed |
| What does leave mean? | Keep unfinished personal todos in the original pi conversation with the same status. | User selected original conversation only, not deletion or completion. | confirmed |
| Does either mode release shared obligations? | No; resolve or hand them off first. Running work still blocks wrap. | User's choice and the existing [wrap flow](../../../src/pool/wrapflow.ts). | confirmed |
| What about earlier callers? | Preserve the finished-list call and the waiting-only preview and token contract. | [Existing tests](../../../tests/wrap-backlog.test.ts); old callers cannot opt into a broader move by accident. | grounded |
| Where does authority come from? | The existing role, local user and approval rules; an idle nudge is not an instruction to set work aside. | [Main eligibility](../../../src/wrapup.ts) and [backlog checks](../../../src/pool/backlog.ts). | grounded |
| What identifies the project and the work? | Use the work store's project root and the current branch's authoritative tasks and owed replies. | [Backlog planner](../../../src/pool/backlog.ts), [owed replies](../../../src/owed/main.ts). | grounded |
| How is recovery identified? | Verify matching local records by session and todo UID; verify the original batch against the Ledger move before reporting. | [Record identity and conflict checks](../../../src/pool/backlogstore.ts). | grounded |

Example: a draft, a review waiting for a reply, and a follow-up blocked on the review all go to one local backlog on save.
Leave keeps all three in pi, including the review's evidence.
A live worker or an unresolved pool claim prevents either wrap; the owner deals with it first.
Neither choice changes who can read a task, publishes a ticket, changes `/boss close`, or adds another ledger.

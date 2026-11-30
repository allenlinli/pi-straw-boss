# boss_rotate: a main rotates its session in its own pane

Status: designed on `feat/boss-rotate` (base 0.125.4, `9b3c7e88`), not released; ships as 0.126.0. The coordinator's todo #165.

## Why

`boss_handover` opens the successor in a new tab: the old main stays until it closes itself, the tab moves, and the boss finds the work in another place. A main whose topic ended, or whose context is messy while its todos are clean, wants a fresh context and nothing else: the same pane, the same tab, the same name, kind and topic, and the same place on the board. pi starts a fresh session in the same process with `/new`; `boss_rotate` is that `/new`, driven by sb, with the handoff and the main's state carried across. A rotation is a handover whose successor is the same pane.

## Decisions

- **pi's own API, no keys.** pi lets a command handler replace the session (`ctx.newSession`, `ExtensionCommandContext`; `docs/extensions.md`, "Context and session changes"; `newSession({ parentSession, setup, withSession })` in `dist/core/agent-session-runtime.js`). A tool's context has no such method, and pi warns that calling it from a lifecycle handler can deadlock. So the tool registers nothing new in the pane: it hands pi the line `/sb-rotate <token>` with `pi.sendUserMessage(line, { expandPromptTemplates: true })`, which pi runs as an extension command before any input handler (`AgentSession.prompt`), even while the turn streams. Nothing is typed into the editor, no draft is touched, and the line is no prompt: the typed-override rule (an sb-touched draft never counts as the boss's words) never comes into play. The token is random, held in this process, and good once; a boss who types `/sb-rotate` gets a notice and nothing happens.
- **After the turn.** The command waits for the agent to be idle (`ctx.waitForIdle()`), so the rotation happens once the turn that called the tool ended; the tool's result tells the model to end its turn.
- **Handoff first.** The handoff file must exist and be a regular file, and `reason` is one line of 1 to 200 characters, as for `boss_handover`. `boss_rotate` with `reason` alone prepares: it opens nothing and lists the unfinished tickets to hand off with `team_work handoff`.
- **The ticket reminder fires before rotating.** When `team_work` is registered and open todos are bound to tickets (`metadata.ticket`, 0.125.2), a rotation is refused until this session has shown the reminder for each of those tickets: the preparing call shows it, and a call with the handoff that names a ticket not yet shown refuses with the reminder, nothing changed. The second call rotates.
- **Refused while anything of the session runs.** A subagent, a monitor, a loop, a `boss_watch` watch, an open dialog, a train step the main owns (an open todo with `metadata.sb`), or a queued message. The probe is rotation-close's (`stillruns.ts` `strict`): a read that fails counts as running. A rotation would retire what runs, and the successor could not take it over.
- **The todos go through the ledger.** sb writes the branch's snapshot beside the handoff (`handoff.md` → `handoff.todos.json`, `handovertodo.ts`) at the call and again when the turn ends, so the list the new session imports is the final one, and the new session's first message says to `todo import` it first. Nothing is retyped.
- **The new session's state, as a handover hands it on.** Its topic (the same record under the new id), the forks the main started and nobody imported yet (each record names the new session as its source, as `boss_handover` does; each is checked again under its lock, so a record that was removed, imported, or taken by another main meanwhile is left as it is, and only the records rewritten are reported: review F005, which `boss_handover` shares), the replies it owes (`straw-boss-fork` `owes`, answered by a send to the asker, as a fork's), the devices it holds (`link/holds`), and its open wait cards: the sb server delivers a card's notice to the session its raiser rotated to, following the rotation marks of the role records. Its kind, opener and name come with it as entries of the new session, and its role record is marked handed over (`rotated: true`) so no tower raises the old session as dead or revives it. That record stays beside the new main's as lineage only, for the wait cards: it is never the tab's main record, never held, and never taken back at a restore (review F004).
- **The commit point is pi's teardown.** Everything that can be refused is checked again in the command, after the turn ended and before `newSession`. A refusal there, a `newSession` that is cancelled (another extension's `session_before_switch`), or one that throws before it tears the old session down leaves the old session in charge: no ownership changed (its topic, forks, owed replies, held devices and wait cards are still its own; files sb only wrote may remain: the todo list beside the handoff, and a fork's move or handoff file made whole), and its model hears why in a message that starts a turn. pi's interactive mode handles a session it cannot create itself, as for a typed `/new`: it shows the error and ends (`handleFatalRuntimeError`), and no extension hears of it; the old session file is then the parent of nothing, and `pi --session` brings it back. What sb writes for the new id it writes in `setup`, after the teardown and before the new session starts; a write that fails there cannot bring the old session back, so the new session's first message names it.
- **Same pane, same tab, by proof.** The new session claims the main's role only when its start is a `new` one, its branch carries the rotation entry sb wrote in `setup` (before pi flushed anything to disk, so only this process wrote it), the entry names the previous session file pi reports, this pane and this tab. It then claims the tab naming its predecessor: the tab channel's owner crowns it only when the recorded main is that predecessor or none lives (`election.ts`), so a member crowned in the gap keeps the tab and the new session is told so (review F001). Only then does it get its first message.

## The tool

```
boss_rotate {
  handoff?: string,   // an existing file, absolute or cwd-relative; without it the call only prepares
  reason: string      // one line, 1 to 200 characters
}
```

Registered at the join with `boss_handover`, active for every joined session; refused, with the reason, for:

| Caller | Reason |
|---|---|
| a teammate's turn | a teammate cannot replace this main's session |
| a tower | a tower has no such session to rotate |
| a train | a train ends with its milestone report |
| a member | only a tab's main rotates |
| a main a teammate's device opened | its successor would run outside the device's revoke and signed stop (as `boss_handover`) |
| a main that handed over | its work is its successor's already |
| a successor that has not told its old main | it tells the old main first (`call_peer to: caller`) |

## The steps

1. **The tool** checks the caller, the reason, the handoff, the reminder, and what runs; writes the todo snapshot beside the handoff; makes each fork of this main whole from its tombstones (as `boss_handover` does before it hands one on); holds one rotation at a time; and hands pi the command line. Its result says the rotation waits for the turn's end.
2. **The command** (`/sb-rotate <token>`) takes the schedule at once (pi runs the line while the turn still streams, so a second `boss_rotate` in that turn is refused as under way), waits for idle, checks again (the same refusals as the tool, after its last await: review F002), writes the todo snapshot again from the branch as it stands at the turn's end (review F003: the snapshot of the tool's call is never imported), reads the owed replies and the topic, and calls `ctx.newSession({ parentSession: <old file>, setup })`.
3. **`setup`** (pi has torn the old session down; its new session manager holds the new id) appends to the new session: its name (`session_info`), sb's entry (`rotation`: the old id, file, pane, tab, the time and the first message; the kind, its opener and opener's pane), and the owed replies; then writes the topic, the forks, the holds, the old role record's mark, and the ledger's `handover` row (`why: rotate`).
4. **The new session** starts (`session_start`, reason `new`), proves the rotation, joins, claims the tab naming its predecessor, drops the entry's claim (`rotation: null`), and sends itself the first message (a custom `straw-boss-rotate` message that starts a turn): who rotated and why, the todo import, the handoff to read, what to recreate, and anything `setup` could not write.

## What stays behind

Nothing runs across a rotation: the refusals make sure no subagent, monitor, loop or watch is lost. The successor recreates what the handoff lists. A `boss_handover` successor relationship does not carry over (both refusals above).

## Tests

`tests/rotate.test.ts`: a rotation that succeeds (same pane and tab, a new id that is the tab's main with the old name, kind and opener, the import and handoff in its first message, the old record marked); each refusal (subagent, monitor, loop, watch, train step, the reminder, the caller rows); the transfer of the topic, the forks, the owed replies and the wait cards; and the rollback (a refusal found by the command, a cancelled and a throwing `newSession`: the old session still the main, nothing moved, and told).

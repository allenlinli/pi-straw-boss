---
title: Quick start
description: Talk to one main agent per tab, and see the net work in four steps.
---

## How you work with it

**You talk to the main agent of the tab you work in, and to nobody else.**
The main agent is your entry point: it plans the work, dispatches subagents, checks their results, talks to the tower for you, and comes back to you only for the decisions that are yours, such as a merge or a deploy.

- **One task, one tab.** For a new piece of work, open a new Herdr tab, start pi there, and give it the task as you would give any pi. When the work grows (several steps, dispatching subagents, or more than one app), that pi becomes the tab's main agent by itself. Type `/boss` in it to make it the main at once.
- **You do not need to talk to the tower.** The tower coordinates the mains of a workspace and never asks you anything; `/boss tower <prompt>` is there for the rare time you want to tell it something. When a main is stuck on a decision only you can make, it reaches you as a question in that main's tab or as a wait card in the [browser view](/pi-straw-boss/docs/guide/browser-view/).
- **Leave subagents and chatters alone.** The main that launched a subagent speaks for it and reports its result to you. If you spot a mistake while a child works, tell the main: it can use `subagent_steer` to correct that child's next step without restarting it. Once the run ends, the main uses `subagent_resume` instead.
- **Give each check an owner.** Put the parser test on the parser fix, and put the full suite on a separate todo that depends on the fix. See [Delegating a check](#delegating-a-check).
- **Answer from where you are.** Questions that agents wait on show in their own tab, in `/boss gui`, and in `/boss answer`. Answer each in one place; the others clear. To handle wait cards without leaving your terminal, type `/boss wait`. If you use rpiv's `ask_user_question`, Tab switches cards and Enter chooses the highlighted action.

```mermaid
flowchart LR
  you(["You"]) -->|"your task"| main["Main agent<br/>of your tab"]
  main -->|subagent| sub["Subagents"]
  main -->|call_tower| tower["Tower"]
  main -->|"decisions that are yours"| you
```

The [head tower](/pi-straw-boss/docs/guide/head-tower/) is the one other entry point, and it is optional: one long conversation that hands each instruction to the workspace that owns it, for when you work across several projects at once or go to sleep ([Auto mode](/pi-straw-boss/docs/guide/auto-mode/)).
What each icon on the screen stands for is in [Icons](/pi-straw-boss/docs/guide/icons/).

## Delegating a check

Suppose a parser fix needs `npm run test:one -- tests/parser.test.ts` and the main will run `npm test` on the combined work.
Set the focused command in the fix todo's `check.commands`, then make the full suite a separate todo with `blockedBy` pointing to the fix.
Pass the fix's todo UID, or its `<session8>#<id>`, as `item` when calling `subagent` or `subagent_resume`.
The child's brief shows the parent item and separates the checks it runs from the checks the parent keeps.
A quick scout launched without `item` can still investigate, but that launch does not link its runs to the todo.

With pi-todo-ledger, a branch-bound command counts when the ledger witnesses it on the bound head in the completing session or in a child that session launched on the item.
A worker's written report helps the main find the result; it cannot stand in for that record.
Keep a required failing run and a review verdict separate from the passing command.
The main still runs the combined check it kept for itself.

**Candidate behavior, not in the `0.180.0` release:** on launch or resume, sb asks a compatible ledger for current instructions for the child's checkout.
Skip a command marked `green on head` only while the checkout stays clean and on that commit.
If no valid instructions come back within one second, the brief keeps the original check; an empty list of missing checks alone does not clear it.
A compatible ledger can also recognize [checks already under way](#when-a-check-is-already-running).

### When a check is already running

In the candidate, sb can refuse a duplicate heavy `bash` or `MonitorCreate` call before it starts.
The commands must match on the same checkout and commit, and one run must be able to supply evidence for every todo the refused call would serve: either in the same session or in a child the main launched on those todos.
Unrelated work and train gates do not share a check this way.

`sb: not run` is a refusal, not a pass or a request queued to run later.
Wait for the named call or monitor to finish, then read the todo's check status and run whatever is still missing.
If the refusal says a previous reservation is being removed and gives no result, retry as directed.
After sleep, a live reservation can stay in force while the machine wakes; use the same status check rather than starting a second copy.

## See the net in four steps

1. **Open pi in a Herdr tab and give it work.** It joins the net by itself. When its work grows, it promotes itself to the tab's main agent, which also opens the workspace's tower. Type `/boss` to make it the tab's main yourself.
2. **Type `/boss status`** to see each tab's main agent and the towers.
3. **Type `/boss tower`** to open the workspace's tower and watch its dashboard. It also opens by itself when agents start to collide. You do not need to talk to it.
4. **Type `/boss gui`** from any session to see the whole net in your browser.

![The browser's workspace dashboard for Harbor API: its tower, squads, agents, and subagents](/pi-straw-boss/docs/img/tower-dashboard.png)

## The tower runs on its own

The tower service of the sb server is on by default: it wakes for events and keeps a small memory, so you do not have to talk to it.
`/boss tower <prompt>` writes to it, `/boss memory` shows its memory, and `towerModel` in the [configuration](/pi-straw-boss/docs/reference/configuration/) gives it a lighter model.
How a run works, and what a handoff note is, is in [How a tower runs](/pi-straw-boss/docs/guide/concepts/#how-a-tower-runs).

## Next

- [Concepts](/pi-straw-boss/docs/guide/concepts/): who is a chatter, a main, a tower, and the head tower, and every kind of agent and run.
- [Icons](/pi-straw-boss/docs/guide/icons/): which icon and sidebar mark stands for which role and kind.
- [The browser view](/pi-straw-boss/docs/guide/browser-view/): the map, comms, alerts, and the Zen view.
- [Commands](/pi-straw-boss/docs/reference/commands/): every tool and `/boss` command.

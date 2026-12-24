---
title: Install
description: Install pi-straw-boss and the packages it needs.
---

```bash
pi install npm:pi-straw-boss
```

Use [Herdr](https://herdr.dev) for the Straw Boss network, towers, and GUI integration. Subagents and sessions in Herdr worktree workspaces never join the net: the session that launched them speaks for them.

## Local Pi dispatch in Orca

Make sure the launching session can find `orca` on `PATH` and new terminal shells can find both `pi` and `orca`.
No extra Orca skill is required.
Outside Herdr, ask Pi to launch a Pi subagent from either of these local Orca sessions:

- Open a Pi chat at the root of the Orca worktree, not in a subdirectory.
  Straw Boss opens a new terminal tab in that worktree for each child.
- Start `pi` in a local Orca terminal.
  Straw Boss opens a pane for the child, or a new tab in the same worktree once the tab reaches its pane limit.

The result goes back to the session that launched the child.
To stop a running child, ask that same session to cancel it.
If you move or restart a pane, Straw Boss may no longer be able to verify it.
Check the pane yourself before closing it.

For launches from a terminal, dispatch, result delivery, and cancellation were verified on macOS with Orca CLI 1.4.316 and pi 1.10.0.
The optional [SB Net plugin for Orca](/pi-straw-boss/docs/guide/orca-plugin/) lists children under their parent terminal in the sidebar.
A chat has no terminal of its own, so SB Net does not link the children to the chat.
Neither local dispatch nor the panel provides the Herdr network, towers, or GUI approvals in Orca.
Other agent hosts, remote Orca sessions, Orca on Windows, and other terminal apps are outside this option's scope.

## Requirements

For Herdr sessions:

- **pi inside Herdr 0.9.4 or newer.**
- **Herdr's pi integration**, `herdr integration install pi`. Without it Herdr does not name a pane's pi session, and the session cannot join the net. Each session warns once, 20 s after its start, when the integration is missing.
- **[pi-intercom](https://www.npmjs.com/package/pi-intercom) 0.18.1 or newer.** The net's channels and messages, the GUI's dialog relay, and the sb server's connection run over it. The server checks the version at start and reports an older or missing pi-intercom in `start-error.json` and in `boss_server status`.
- **Skills that declare the [merge-train contract](/pi-straw-boss/docs/guide/merge-train/#the-merge-train-contract)**, only for the [merge train](/pi-straw-boss/docs/guide/merge-train/). The `integrating` and `deploying` skills are the train's procedure, and [pi-anchorloop](https://www.npmjs.com/package/pi-anchorloop) 2.16.3 or newer provides them. Without them, a main or integrator that meets a car slip reports `blocked` naming the contract and merges nothing.

Windows support is experimental.
See [Windows](/pi-straw-boss/docs/reference/how-it-works/windows/) for what differs.

## Works with

Choose the packages for the features you use.
For `boss_rotate`, check the requirements below the table.

| Package | What Straw Boss does with it |
| --- | --- |
| [pi-herdr-agents](https://github.com/giuseppecrj/pi-herdr-agents) | Not needed: Straw Boss hosts subagents itself ([The subagent host](/pi-straw-boss/docs/reference/how-it-works/the-subagent-host/)). If pi-herdr-agents launches your subagents, the startup warning shows the command to remove it. Run that command and then `/reload` to switch to Straw Boss. With either host, subagents appear under the session that launched them, in the tower dashboard, the sidebar, and the GUI. Under either host, a chatter that dispatches one is promoted to main, and its tower opens. |
| [@juicesharp/rpiv-ask-user-question](https://www.npmjs.com/package/@juicesharp/rpiv-ask-user-question) 2.13 or newer | `ask_user_question` questionnaires can be answered or cancelled from the GUI, and a waiting one marks its unit as waiting. |
| [pi-robot-hand](https://www.npmjs.com/package/pi-robot-hand) 0.3.0 or newer | `robot_hand` selectors can be answered from the GUI. |
| pi-code (hooks extension, with its dialog events) | Its hook confirmation ("Allow bash?") can be answered from the GUI. |
| [pi-better-show](https://www.npmjs.com/package/pi-better-show) 0.1.0 or newer | A session's documents open beside its comms, and Markdown block answers go back to the owner. Archived pi-herdr-doc-review still works as a document source. |
| [pi-todo-ledger](https://www.npmjs.com/package/pi-todo-ledger) | Supplies todos for plan graphs, witnesses runs for bound checks, and shows train cars and questions waiting on you. List it before `pi-straw-boss` in `settings.json` `packages` so it sees commands before sb wraps them for heavy slots. Reload after changing the order. |
| [@juicesharp/rpiv-todo](https://www.npmjs.com/package/@juicesharp/rpiv-todo) 2.13 or newer | Fallback source for the GUI todo list when pi-todo-ledger is absent. |

Todos that move along with their [train cars](/pi-straw-boss/docs/guide/merge-train/) need pi-todo-ledger 0.23.0.
With sb's subagent host active, `boss_rotate` requires pi-todo-ledger 0.22.0 and [pi-todo-monitor](https://www.npmjs.com/package/pi-todo-monitor) 0.2.0.
Even with the host off, if the ledger answers the rotation check, the monitor package must answer too.
In either case, a missing monitor reply blocks rotation even for an idle session with an empty todo list.
The older `pi-loop-monitor` 0.2.8 still reports exits to `thread_wait`, but it cannot transfer running jobs.
Before switching, let the old monitors finish, remove `pi-loop-monitor` using the source shown by `pi list`, then install `pi-todo-monitor` and run `/reload`.
Never load both monitor packages: they register the same tools.

Any extension's `select` and `confirm` can be answered from the GUI too, with no change to that extension.
The first answer, in pi or in the GUI, wins.
`input`, `editor`, and `custom` dialogs are never touched: they show read-only in the GUI, with the terminal one tap away.

## Optional Herdr plugins

Two Herdr plugins ship in the repository: a net view for Herdr's sidebar and a reaper for the panes and checkouts agents leave in worktree workspaces.
See [Herdr plugins](/pi-straw-boss/docs/guide/herdr-plugins/).

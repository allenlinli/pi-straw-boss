---
title: SB Net for Orca
description: See local pi sessions and their subagents in Orca, and switch to their terminals.
---

SB Net lists local pi sessions in Git worktrees and ordinary folder workspaces. Each child appears under the session that launched it. Select a row to switch to its terminal, even when two children have the same name.

In this example, selecting either `hold` row opens the corresponding terminal pane in `GitTest` or `FolderTest`. The shaded row is under the pointer; it does not indicate which terminal has focus.

<img src="/pi-straw-boss/docs/img/orca-sb-net.png" width="350" alt="Orca SB Net panel with a working hold subagent under each of GitTest and FolderTest" />

## Install and open

The panel was verified on macOS with Orca 1.4.316, pi 1.10.0, and SB Net 0.1.0. Enable Orca's pi integration for agent status and use pi's default agent directory (`~/.pi/agent`).

1. Pin the pi package, then run `/reload` in pi. The npm package includes `orca-plugin/`; installing it in pi does not install or approve anything in Orca.

   ```bash
   pi install npm:pi-straw-boss@0.182.0
   ```

2. In a local Orca terminal, install the plugin from its absolute path. This is the path for a user-wide npm install with pi's default agent directory:

   ```bash
   orca plugin install "$HOME/.pi/agent/npm/node_modules/pi-straw-boss/orca-plugin"
   ```

   SB Net runs as a trusted Node worker. Before approving it in Orca, verify the source and review the requested grants: `workspace:read` to find workspaces and terminals, `workspace:write` (used only to focus a terminal), and `agent:read` for agent status. Orca approval is separate from the npm pin.

3. Open the panel and launch a child from a local pi session to check the connection:

   ```bash
   orca plugin open local.sb-net --panel net
   ```

   The child should appear under its parent. Click it to switch terminals; cancel it from its parent to remove the row. If a session is missing, check that it is local, uses the default agent directory, and has loaded the pinned package.

The panel uses local dispatch records that expire after 30 seconds without a refresh. It does not reliably highlight the currently focused terminal, and it does not provide the Herdr network, towers, or GUI approvals.

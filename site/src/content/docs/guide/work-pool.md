---
title: The work pool
description: "Hand work to the project instead of to one main: an idle main of the same project claims it and brings the whole todo with it."
---

Each project has a work pool on each computer: todos nobody has claimed yet, and todos that come back on a schedule.
A main that runs out of work takes the next item itself, so work does not wait for a tower to route it.
A project is one repository with all its worktrees.

## Handing work off

A main that wants someone else to do part of its list moves those todos to the pool and posts them:

```text
todo {"action": "move", "ids": [4, 5], "to": "pool"}
pool {"action": "post", "move": "<the movePath it answered>"}
```

Each todo becomes one item; a `blockedBy` between them becomes an order between the items.
If the main forgets the second call, sb posts the move when its turn ends.
Fresh work goes in with `pool {"action": "post", "task": {"subject": "…", "anchor": "…", "points": 2}}`.

You post as yourself with `/boss pool post <subject> [--points N] [--project DIR]`, and a script with `cli.mjs pool post`.

## Claiming

Once a minute the sb server offers each waiting item to one idle main of the project: its pane is not working, it has no ready todo and nothing running, and its topic covers the item.
The main claims it and imports the file the claim names:

```text
pool {"action": "claim", "item": "p_k3f9qa2bcd"}
todo {"action": "import", "path": "<the claim file>", "append": true}
```

The todo arrives whole: its subject, description, anchor, evidence, branch binding and run history.
Two mains that claim at once cannot both win.
An item no idle main took in 15 minutes is a `pool_waits` notice to the project's tower, which may open a main for it.

## Standing work

`pool post` with `every` (`30m`, `2h`, `1d`, up to 7 days) makes a standing item: once a run is done, it comes due again after that time.
Only one run of it is claimed at a time.
A standing main is offered standing items and items directed at it, and nothing else.

## When a holder goes away

A main that rotates or hands over keeps its claims: its successor holds them, and nothing is rewritten.
A main that dies keeps its claim for 30 minutes, the time its tower has to revive it; after that the item goes back to the pool with the progress its session recorded.
A main closed for good keeps it while its tower may still reopen or adopt its work, up to 24 hours.
A copy left behind after its claim went back cannot be updated or completed, so two mains never finish one item.

## On the page

The head page's work board has a **Pool** fold: each item with its state, holder, points and due time, and **Drop** to end one.
`/boss pool` and `/boss board` show the same in pi, and `board_read` gives agents the items in section `pool`.

The full rules are in [The work pool](/pi-straw-boss/docs/reference/how-it-works/how-it-works/#the-work-pool).

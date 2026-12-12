---
title: Merge train
description: Batch a project's reviewed branches into trains, so the heavy gates run once per train instead of once per branch.
---

A project can give each app a merge train.
Instead of each coordinator merging its own branch, one **integrator** main takes the coordinators' branches as **cars** and forms **trains**.
Each train merges its cars together, has the combined result reviewed once, and runs the heavy gates (lint, build, full suites) once.
Where the app lists the stage, the train goes on to deploy.

It is opt-in, per app, in the project's `apps.json`.
An app without the `integration` field keeps the old flow.

## Who does what

| Who | What |
| --- | --- |
| **Coordinator** (a main) | Reviews its own branch (no P0 or P1 findings), runs the behaviour tests for its change and the project skill's light checks, runs the acceptance the app requires (with your nod), then sends a **car slip** with `call_tower` `why: shared`. |
| **Tower** | Forwards the slip to the project's one integrator, opening it when none runs, and opens each train when the integrator asks. |
| **Integrator** (`integ <project>`) | Receives or returns each car, forms trains, and asks the tower to open them. It does not supervise a train. |
| **Train** (`train 1106m`) | A session of its own for one train, doing the steps below. It never waits on a person. |

```mermaid
sequenceDiagram
  participant C as Coordinator
  participant T as Tower
  participant I as Integrator
  participant R as Train
  C->>T: car slip
  T->>I: forwards the slip
  I-->>C: received or returned
  I->>T: asks for a train
  T->>R: opens the train
  R->>R: steps below
  R-->>C: landed or dropped
```

A train does these steps, then ends:

1. Assembles the cars on the latest base in a worktree.
2. Has a fresh reviewer read the assembly.
3. Runs the full gates.
4. Merges, and watches the pipelines.
5. Where its stages say so, deploys and verifies.
6. On a failure, rolls back or reports.

A car has four states, and the sb server sends the coordinator a notice for each:

```mermaid
stateDiagram-v2
  [*] --> received: the integrator accepts the slip
  [*] --> returned: the integrator refuses it
  received --> landed: the train merged it
  received --> dropped: the train dropped it
  landed --> [*]
  returned --> [*]: notice to the coordinator
  dropped --> [*]: notice to the coordinator
  returned --> received: the same head is sent again
  dropped --> received: the same head is sent again
```

A returned or dropped car that its coordinator sends again with the same head, its slip put right, is received or returned as a new car would be. A landed car is not received again: a car lands once, and the coordinator of one that is sent again is told it is on the base already.

Integrators:

- A project has one integrator on the whole computer. Its project is `integration.project` at the top of `apps.json`, else the repository's folder name; set it when your integrator already runs under another name.
- Integrators you already run under names of their own (such as `integ FE2` and `integ v3`) stay: the tower opens none beside them and forwards each slip to the one that runs that app's trains.
- On a shared box, a main opened for a teammate's device sends its car slip the same way.

## Find a car

Run `/boss cars` to see the cars and their states in the terminal. In the browser, open the coordinator's unit card and choose **See this train** on a car to jump to its train in the yard. See [Cars and the yard](/pi-straw-boss/docs/guide/browser-view/#cars-and-the-yard).

## What you set

- **`apps.json`**: a top-level `integration` (`skill`, `maxCars` 4, `maxWaitMin` 60, `maxTrains` 3) and a per-app `integration` (`base`, `skill`, `stages`, `accept`, `targets`). [`prompts/apps-config.md`](https://github.com/wayne930242/pi-straw-boss/blob/main/prompts/apps-config.md) describes every field.
- **Stages.** `merge` always, then optionally `deploy`. An `auto` target takes every train on the config's standing word; a `strict` target (the default) takes a train only where every car's slip carries your authorization for it.
- **The project skill.** Every concrete check lives there, under the headings the `integrating` skill names in its Project skill contract: `## Light checks`, `## Train assembly`, `## Full gates`, `## Merge`, `## Post-merge`, and, as needed, `## Deploy`, `## Deploy verify`, and `## Acceptance`. Straw Boss sets the flow and names no environment.

## Verify a private SSH repository

Straw Boss verifies `landed` against the actual integration branch.
The default proof uses the repository's `origin` and does not read `~/.ssh/config`, so an SSH alias used by your normal Git checkout is not a proof endpoint.
On Linux, an administrator can leave that checkout alone and configure a separate, read-only SSH route for proof in `/run/straw-boss/train-proof.json`:

```json
{
  "v": 1,
  "projects": [
    {
      "project": "acme",
      "checkout": "/srv/work/acme",
      "app": "web",
      "base": "develop",
      "url": "ssh://git@git.example.org:2222/team/acme.git",
      "knownHosts": "acme.hosts",
      "identity": "acme.pub"
    }
  ]
}
```

- Use the canonical directory of the tower's workspace and the project, app, and branch names from its integration configuration.
  This binds the main repository only, not a submodule.
- Provision the policy and the two named files in `/run/straw-boss/` before the server starts.
  Use a root-owned real directory and root-owned regular files, without symlinks or group or other write permission.
  Keep all three files stable while the server is running.
- Put one independently verified host-key line in `acme.hosts`, in `[git.example.org]:2222 <key-type> <public-key>` form for a nondefault port.
  Put the public part of a repository-scoped, read-only deploy key in `acme.pub` as `<key-type> <public-key>` without a comment.
  The corresponding private key belongs in the SSH agent available to the Straw Boss server, not in these files, project settings, or a URL.
- Start the server with an administrator-controlled path to Git and SSH.
  The proof does not use the normal Git remote, other SSH identities, user SSH configuration, or interactive prompts.
  The host-key check remains strict.
  This is not a separate OS account or sandbox for the train.

A pinned receipt fails rather than accepting an unchecked car when proof is unavailable.
Open a pinned train from a tower run of the Straw Boss server, not from a resident Pi tower.
Use one complete `project:`, `code:`, `app:`, and `base:` line in the manifest header, followed by the car slips as received, each on its own block.
After a merge, the coordinator gets `landed` only when the server verifies the requested commit on the pinned branch.
If the policy is absent, normal train proof behavior is unchanged.

## The merge-train contract

The train's procedure is not in Straw Boss.
It is two skills, `integrating` (merge) and `deploying` (deploy), and Straw Boss binds the places they leave open.
Straw Boss asks for no particular package: the two skills pi loaded must each declare the **merge-train contract**, version 1, in their frontmatter.

```yaml
metadata:
  merge-train-contract: "1"
```

Version 1 is what Straw Boss's prompts assume of the two skills:

- They are named `integrating` and `deploying`, and the stages are `merge`, then optionally `deploy`.
- They read one `## Seam bindings` block from the session's instructions, with the seams Handoff route, Batch owner, Approval, Record, Escalation route, Settings, and Step runner.
- They find the project's checks under the Project skill headings above (also `## Urgent lane` and `## Load`), exactly as written.
- A car's coordinator runs its acceptance before handoff, as `## Acceptance` says; no stage of the train waits on a person.
- A car arrives as a `car:` slip that carries `auth`, `accept`, `deploy`, `departs`, and `coordinator`.
- The settings are `base`, `skill`, `stages`, `accept`, `targets` (`auto` or `strict`), `maxCars`, and `maxWaitMin`.

The version is a whole number, and it rises only when a host written for the version before would go wrong.
A skill that still serves the older hosts lists both: `merge-train-contract: "1 2"`.

Straw Boss checks the declaration itself, because a model cannot tell a stale procedure from a current one by reading it.
Until both skills declare the contract, a train's and the integrator's `todo` and `MonitorCreate` calls that change something are refused with the reason, and nothing departs.

[pi-anchorloop](https://www.npmjs.com/package/pi-anchorloop) is one implementation, and the one Straw Boss is developed with.
2.16.3 is the first release that declares version 1 in its skills; earlier releases carry no declaration, and Straw Boss refuses them.

## Turning it off on a computer

Set `STRAW_BOSS_INTEGRATION=off` in the environment of `herdr server` and its sessions, or `"integration": "off"` in the [configuration](/pi-straw-boss/docs/reference/configuration/).
No main or tower then takes the integrator role, a merge or a deploy waits for your word, and `integration` in `apps.json` is ignored.

## Commands

`node dist/server/cli.mjs train status` lists every train, its steps, waits, locks, and cars.
`train check` validates a slip and its acceptance evidence before it is sent, and `train clear` releases what a train whose session is gone still holds. `train end` ends a stale train that no land step will end (its cars all left, or its session died after the merge), as `landed` with the commit or `none`, with a reason and evidence; `train status --state stale` lists the ones left.

The rules are in [Merge train](/pi-straw-boss/docs/reference/how-it-works/how-it-works/#merge-train).

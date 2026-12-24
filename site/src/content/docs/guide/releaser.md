---
title: Releaser
description: Give customer releases their own main agent, separate from the merge train.
---

Use a **releaser** for customer deployments after the [merge train](/pi-straw-boss/docs/guide/merge-train/).
The integrator reports what landed and was verified on the project's integration target; the releaser checks what can ship and follows the project's release procedure.

## Assign release duty

Run `/boss releaser` in a local pi session in the project's checkout, with integration enabled and a readable `apps.json`.
Use the tab's main or a tab with no main; the command does not take over from an existing main.
Only one main per project on this computer can hold release duty across its tabs and worktrees.
Straw Boss reads the project name from the top-level `integration.project` in `apps.json`, or uses the repository folder name if that field is absent.
If a releaser already runs, send the request to it instead of starting another one.

The releaser gets its own role prompt and a rocket mark in [Herdr and the browser](/pi-straw-boss/docs/guide/icons/#kinds-of-main-agent).
Release duty belongs to a main agent and grants no deployment authority.

## Prepare a customer release

1. **Ask the integrator.** On taking up the work and before each release, the releaser uses `call_peer` with `to: integrator` and `ask: true` to ask what can deploy.
   sb also sends the releaser each landing by itself, built from the cars' records: app, version, verified targets, cars with their heads and commits, and the cars that did not land. The integrator adds only holds.
   The integrator's answer names the apps, versions, integration targets and verified deployment IDs, landed cars and their heads, tickets, and any holds.
2. **Check the evidence.** A landing message tells the releaser to check again; it does not authorize a release or prove that the listed version still runs.
   Both agents check the app's integration settings and project workflow to identify the required target (`ws01` for `moldplan-center`).
   If the target is unknown or unverified, the release stays on hold.
   The releaser needs a current answer: all included cars have landed, the exact version is verified on that target, and no return, drop or other hold is open.
   It checks the running version and successful deployment ID against the answer.
   If it cannot reach the integrator, the evidence is missing or conflicts, or the version has changed, the releaser stops that release and tells the tower what's missing.
3. **Review the plan and authorize the targets.** The releaser uses `show_doc` to present a plan page with the exact targets, versions, risks, rollback steps, and verification.
   Customer staging needs an explicit project grant that covers the target.
   For each production target, you must explicitly approve the current plan page; auto mode, a delegate, and a staging grant cannot substitute for that approval.
4. **Deploy and verify.** The releaser follows the project's gates and verifies each customer's staging before deploying to that customer's production environment.
   On failure it stops, reports the evidence, and follows the approved rollback plan.
   It reports verified versions, deployment IDs, and remaining holds to the requester and the tower.

In `moldplan-center`, the releaser follows the project's `docs/release-workflow.md` and uses `mpi release`.

## Keep integration and release separate

The releaser's prompt leaves merging cars and feature work to the base branch, train runs, and car decisions to integration; cutting a release and merging it back follow your project's release workflow and its approvals. sb also refuses train todos, train departures, and `train_car` calls from the releaser.
The integrator's prompt leaves customer deployments to the releaser, and sb blocks recognized production deployment commands from the integrator.
These checks catch direct calls; they do not sandbox shell access or replace the project's deployment controls.

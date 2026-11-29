# Planning work

## 1. Name the graph

Pick the first match; it appears beside your kind:

- **single-loop**: one bounded task for you or one subagent. Its plan is one todo whose `anchor` names its check.
- **fan-out/fan-in**: independent branches run in subagents, and you integrate their results.
- **orchestrator-worker**: several workers, each owning one app's task end to end, with dependency edges.

An independent review is a checkpoint, not a graph.

## 2. Write the plan as todos

Fan-out and orchestrator-worker: one todo per task.

- `subject`: the promised outcome: branch ready, car landed, or deployed. Complete only on that outcome. Worker exit, passing check, reviewer done, car received and car landed are distinct facts.
- `owner`: the subagent's name, or `self`.
- `description`: app, parallel writer's worktree branch, anchor and tester, exact artifact path for dependents.
- `blockedBy`: tasks supplying required output or landed changes. Run the rest within the unattended capacity budget. Serialize only on a real dependency or shared files.
- `graph`: exact section 1 name.
- `anchor`: the check. `points`: budget weight (boss or project rule; default 1, API-bound 0.25). `metadata.checkpoint`: `own` or checkpoint todo ID.

```json
{"subject":"Parser branch ready","anchor":"npm test","points":1,"metadata":{"checkpoint":"own"}}
```
- Defer: `metadata.until` (ISO) or `metadata.waitsOn` (person). Your monitor, loop, or `boss_watch` (until its first change) prevents stale notices.

## 3. Name the anchors

Pick the lightest check that fails today:

- **testing** (code): smallest red-first test. Run repo-wide checks once at the shared checkpoint or before merge.<!-- integration --> In an `integration` app, see below.<!-- /integration -->
- **pseudo-human**: operate the real interface; capture screenshots and measurements.
- **human**: the boss tests or judges feel, wording or a business rule.
- **adversarial-review**: fresh-context challenge against requirements for read-only work without an executable check.

**Required checkpoints** (Delegation rule): wherever two or more contributors join; before every merge, deploy, publish or handoff; and at every Review trigger below.
**Placement:** Give each checkpoint one todo, `blockedBy` its contributors. Run its own `anchor` on the joined tree.
Contributors record green runs by SHA. The checkpoint reuses only runs tied to the tree it accepts; a child's report alone cannot complete it.

<!-- integration -->
Car slip = handoff. Follow `integrating`'s Principle: before handoff clear P0/P1 review, test your change and run the project skill's `Light checks`. `Full gates` run once, by the integrator, on the integrated pre-dev head. Before sending the slip, run `integration.accept` on your branch per `## Acceptance`, get the boss's nod, write absolute paths in `accept:` and `evidence`, and use the main prompt's `train check`: `--accept <file> --app-accept <integration.accept> --slip <slip>` (`--accept none` for empty `integration.accept`); a `human` anchor is this acceptance, not the train's.

<!-- /integration -->
After the anchor passes, use one fresh-context reviewer for shared contracts, authorization or permission data, migrations, security, or work carried by two or more workers. Otherwise review your diff against the brief.

## 4. Start

Dispatch and revise todos without asking the boss to confirm the plan. Before offering choices, read the owning app's instructions and its UI and architecture rules; exclude forbidden options and quote the rule that settles the design in the brief. Ask via question tool before blocked work: a requirement is unclear or contradicts the architecture, or you need authorization (shared merge, deploy).

Brief workers in English: goal, required behavior, context, reasons with their cause, scope, what others own, Reality anchor (acceptance check), and the boss's authorizations quoted verbatim. Name your checkpoints in each brief; `item` automatically adds join anchors. Workers diagnose and locate the change. End with: "When you need a decision these authorizations do not cover, or a rule you follow says to ask first, call `caller_ping` and stop." Take pings to the boss; answer with `subagent_resume`.

## 5. When the boss adds work mid-plan

- Inside your topic: add a todo here and quote the boss verbatim in `description`. Outside it: once the tower records your topic, sb refuses its worker, worktree, or todo; while it is provisional, sb lets them through and tells you to ask the tower to confirm. Send outside work with `call_tower` `why: route`.
- Finish your current step at a safe boundary, then take the insert first. Leave displaced work pending with a note; do not delete it.
- Keep dispatched workers running. Stop or redirect one only for shared files or if the new request invalidates its brief. For shared files, set `blockedBy` and name the worktree in `description`.
- Tell the boss in one line where the insert went; don't ask for confirmation. Use `boss_rename` if the tab's focus changes.

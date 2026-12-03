# Work priority and full load (2026-12-03)

Status: designed on `docs/priority-load` from `origin/main` 7dc48898 (0.135.0). Not implemented. Every row of [Decisions for the boss](#decisions-for-the-boss) waits for his answer; Phase 0 changes no behaviour and may start before them.

## Boss words (binding)

> 「再來就是資源分配、全負載機制，主塔台要協助確認工作優先性，但這比較複雜，不知道可以怎麼做，也不能讓低優先度的工作完全沒進展」 (2026-12-03)

> 「本來就不該有上限，我自己盯。只有無人塔台要有點數上限，而且不該寫死」 (2026-11-24, [capacity](2026-11-24-capacity.md#boss-words-binding))

> 「照建議：程式碼先轉，塔台只在找不到人時才醒（分段做）」 (2026-12-02, [tower-direct](2026-12-02-tower-direct.md))

So: code decides the order, and a tower wakes only for judgement. The attended Mac gets no points or count cap. Low-priority work keeps moving.

## What exists today

| Part | What it does | Where |
|---|---|---|
| Capacity points | A todo's `metadata.points` (backend 2, frontend 1, no compile 0.5; 1 by default), summed per main and per device once a minute into `capacity/_device.json` with `load1` and `cores` | `src/capacity.ts:252` `joinCaps`, `src/server/capwatch.ts` |
| Under-capacity flag | Budget set, the smallest ready todo fits, and load under 0.7 per core, held 10 minutes | `src/capacity.ts:18` `LOAD_SHARE`, `:282` `roomFor` |
| Worker cap | Unattended device only: a `worker` launch is refused when points in use plus reservations plus its weight exceed `capacity.budget`. The first launcher wins, and a refused launch just fails. The attended Mac admits everything. | `src/workercap.ts:54`, `:64` |
| Budgets | agent-tower-01 5, agent-tower-02 16 (boss, 2026-11-24, from that day's measurements). The Mac sets none (`~/.pi/agent/straw-boss/config.json` has no `capacity`). | memory 2026-11-24 |
| Pool offers | Directed items (`for`) first, then the oldest posted. One offer per idle main per look. | `src/pool/rule.ts:103` `pickOffer`, `:106` |
| Pool `auto` push | An `auto` item nobody here took in 5 minutes goes to the first unattended teammate box with room | `src/pool/place.ts:37`, `:63` `autoLook` |
| Train step load wait | A step with `load: {perCore}` or `{max}` waits while load1 is over its limit | `src/train/waits.ts:65` `loadLimit`, `:68` `stepWaits`; `src/server/traingate.ts` |
| Integrator's Mac rule | Wait while load1 is over 2 × cores (28 on the 14-core Mac). One heavy gate at a time on the machine. FE2 and v3 locks. | moldplan-center `.claude/skills/integrate/SKILL.md:169` (boss decisions 2026-11-04, -11-20, -12-01) |
| Box gate load wait | `remote-gates.sh` waits while box load1 is over `--max-load` or 2 × nproc | moldplan-center `scripts/agent-tower/remote-gates.sh:296-303` |
| Train size | Risk points per train (light 1, medium 2, heavy 4) beyond a floor of 4 cars | [risk-trains](2026-12-02-risk-trains.md#scheduling) |
| Tower queue | The boss's events go before notices, timers and intercom in a tower's queue | `src/server/runcore.ts:55` `PRIORITY` |
| Slow-server tolerance | Hello and poll windows stretch with load per core, up to 4× | `src/server/load.ts:11`, [how-it-works, A slow sb server](../how-it-works.md) |
| Quota | Separate resource: the `straw-boss:pause` seam marks a main paused until its reset | `src/capacity.ts` `pauseOf` |

Nothing in sb knows a work item's priority (`grep -ri priorit src` finds only the tower queue above). pi-todo-ledger has no priority field either; `metadata` passes through. Linear tickets carry one: in moldplan-center's synced cycle (`.ttt/cycle.toon`, 615 tickets, 2026-12-03 04:20Z) 22 are Urgent, 61 High, 161 Medium, 180 Low and 191 have none.

## What full load looks like on the Mac

| When (Taipei) | Reading | Effect | Source |
|---|---|---|---|
| 11-26 to 11-30 | load 4–5.5 per core (56–77) | the sb server answered its hello in 3–8 s: 294 "no proof" refusals, 33 claimed tower runs lost | memory 2026-12-01 00:27 (sb #188) |
| 12-01 15:01 | load 70–86, swap 26.3 GB | swap thrash; the boss let FE2 train 1130y push past the 28 rule once; reboot | memory 2026-12-01 |
| 12-02 01:17 | load 52, uptime 13 days | no new workers started on MP-6102 | memory 2026-12-02 |
| 12-02 20:26 | load ~35 | full test suites of other projects failed on timing ("load flakes") | memory 2026-12-02 |
| 12-02 night | load up to 123 | a customer webchat session (MP-6400) got its tool results 0.7–5.7 s late and disconnected | memory 2026-12-03 04:51 |
| 12-03 12:24 | load 26.8 / 33.2 / 34.0 on 14 cores; 19 points in 11 mains; swap 12.9 of 14.3 GB used 69 minutes after a reboot; `kern.memorystatus_level` 44 | 29 pi processes 8.3 GB RSS, 12 Claude bridge processes 2.4 GB, one next-server 2 GB, OrbStack 1.5 GB | this session: `uptime`, `sysctl`, `ps`, `_device.json` |

What competes:

- **Test suites, type-checks and builds that workers run.** These are the CPU and memory peaks. A full vue-tsc needs about 8 GB. sb gates none of them, except train steps that carry a `load` spec.
- **Train full gates.** They are already load-gated and locked.
- **The processes themselves.** Each pi is 300–470 MB, plus its Claude bridge child. Each worker, main and tower run adds a pair.
- **Model calls.** Light on CPU, but limited by quota, which is a separate resource: the pause seam already handles it, and this design leaves it alone.

Memory is as binding as CPU. The 12-01 thrash and today's swap both show it, and a stopped or slowed process does not give memory back.

## Design

### 1. Where priority lives

Each todo carries a tier in `metadata.priority`: `urgent`, `high`, `normal` (the default) or `low`. `points` uses the same convention. The tier travels with the todo through a pool item, since `PoolTask.metadata` passes through (`src/pool/rule.ts`), and through a todo move.

| Source | Sets | How |
|---|---|---|
| The ticket | the todo's tier when a main creates it from a ticket | Linear 1 Urgent → `urgent`, 2 High → `high`, 3 Medium → `normal`, 4 Low → `low`, 0 None → `normal`. ttt and pi-team-work print it and the planning prompt copies it; ttt's change lives in its own repo. |
| The boss's own turn | `high` by default for a todo created in a turn the boss's input started | The boss-insert latch already knows interactive and RPC input ([boss-insert](2026-11-27-boss-insert.md)); the reminder it prints says so. |
| The head tower | a workspace's default tier, with an end time, from the boss's words ("今天 MP 先") | A new head tool `capacity_priority {workspace, tier, until, why}`, written to `<state dir>/capacity/_priority.json` and read at each look |
| Train steps | `high` | They unblock several cars at once. |

A todo's own tier beats its workspace default, and the workspace default beats `normal`. sb keeps the tier name on the todo and never rewrites it.

`urgent` never waits (§3), so it must not inflate. A `todo:namespace` validator that sb registers for `priority` refuses `urgent` unless one of three things holds: the turn was started by the boss's input, the ticket is Linear Urgent, or the head tower's workspace default says `urgent`. The capacity file counts urgent todos per main so that inflation shows on the board.

### 2. What full load means

The capacity watch reads two signals each minute and gives each device a pressure level. It already reads `load1` and `cores`; the second signal is new.

- **CPU:** `load1 / cores`.
- **Memory:** the share of memory available. On macOS this is `kern.memorystatus_level`; on Linux, `MemAvailable / MemTotal` from `/proc/meminfo`. Windows reads none and stays green on memory.

| Level | Enters when | Leaves when |
|---|---|---|
| green | — | — |
| amber | CPU ≥ 1 per core (14 on the Mac) or memory < 25 % | both clear for 5 minutes |
| red | CPU ≥ 2 per core (28 on the Mac, the integrator's own figure) or memory < 10 %, held 3 minutes | below red for 10 minutes |

The hold and the hysteresis are there because load1 swings and lags by about a minute. The memory figures are a first guess that Phase 0 calibrates. Points and worker counts are not a signal on the Mac (the boss's rule). On a box the points budget stays the cap, and pressure is a second reason to hold.

The level goes into the device row (`DeviceCap.pressure`), the board's device line, and `server.log`.

### 3. What happens at full load

sb controls four start points:

| Gate | What starts | Today |
|---|---|---|
| G1 | a `worker` subagent launch (`workercap.ts` `tool_call`) | unattended budget only |
| G2 | pool offers and claims (`pickOffer`, the claim's reservation) | oldest first |
| G3 | pool `auto` pushes to a box | after 5 minutes |
| G4 | a train step with a `load` spec | its own limit |

**Running work is never paused.** SIGSTOP keeps memory, which is the binding resource under swap. It breaks model streams and the hello windows (the 11-29 "no proof" refusals). The stale and lease clocks of a stopped worker keep running. The only lever on running work is a person's, through the saturation notice in §6.

**At red, a new start that is not exempt waits in a queue.** It is not refused for good:

- The G1 refusal answers with a ticket: `sb: this computer is under full load (load 34 on 14 cores, memory 8 % free); the launch of «mp6400-api» (normal) waits as 3rd of 5. Do other work; sb tells you when it may start, then call subagent again with the same name.` The ticket is written to `<state dir>/capacity/_queue/<id>.json`: session, worker name, tier, points, todo uid, time queued.
- At each tick, while the level is not red, the server grants tickets in rank order (§4): one per minute at amber, up to three at green. A grant goes to the main as an intercom notice and holds for 10 minutes. The main's next `subagent` call with that name passes and its reservation takes the grant's points. A grant left unused goes back to the queue with its wait kept, and two unused grants drop the ticket.
- A ticket goes when its main is no longer live, or its todo completes or is deleted.
- G2 offers and G3 pushes take the same rank. At red the server offers no pool item to a Mac main except an urgent one.

**Never waits, on any device:**

- an `urgent` launch, which includes a boss request the boss marks urgent or the head tower forwards as urgent;
- scouts, planners, reviewers and visual testers (already exempt from the cap);
- a resume of a worker;
- tower runs and a main's own turns;
- a train step past its load wait, so full gates already running, merges, deploys and deploy verify (which carry no `load` spec).

A launch in a turn the boss's input started is `high`, not exempt: it goes first in the queue but still waits at red. Decision D5 asks whether it should be exempt instead.

On a box, today's refusal at a full budget becomes the same ticket and grant, ordered by rank instead of by whoever retries first.

### 4. Anti-starvation: aging

Each queued thing (ticket, pool item, `auto` item) has a rank:

    score = base(tier) + minutes waited / 60
    base: urgent exempt, high 3, normal 2, low 1

Ties go to the longer wait, then to the workspace with fewer points in use, so one main with five launches cannot fill the machine ahead of another. Some figures:

- A `normal` item that has waited 60 minutes ties a fresh `high` one and wins on wait.
- A `low` item that has waited 120 minutes beats every `high` item that arrived after it.
- So a low item waits at most about 2 hours plus the time the items queued before it take, as long as slots open at all.

If slots stop opening because the machine stays red with running work, everyone waits, and code cannot fix that. Two notices cover it: a ticket that has waited 4 hours raises one notice to its workspace tower (repeated every 4 hours), and the saturation notice in §6 goes to the head tower.

The same `rank` function, in a pure module `src/priority.ts`, orders `pickOffer` (directed items still first), the grants, and the `auto` pushes.

### 5. Across devices

- **The attended Mac** has no points cap. It queues at red only (D4).
- **Boxes** keep their points budget (5 and 16) and queue by rank. A box's own red level holds as well.
- **Spill.** While the Mac is red, an `auto` pool item skips its 5-minute local wait and goes at once to a box with room (`autoLook`, the same room test as `held-room`). A Mac main's queued launch does not move by itself, since its worktree is on the Mac. The refusal text names the box with room, and the main may post the work there with `pool {action: "post", device}`.
- A box never spills back to the Mac.

### 6. The head tower's part

Code decides the order, the aging and the admission. The head tower wakes for three things:

1. **The boss's words about priority.** It is already awake for his message. It sets a workspace default with `capacity_priority` and an end time (by default, the end of that day in Taipei), quoting his words in `why`. It never ranks single launches.
2. **Saturation.** The Mac has been red for 60 minutes and a `high` or `urgent` start has waited 30 minutes. The server then sends one `capacity saturated` notice per episode to the head tower and the standing main, listing what runs (mains, points, the top five processes by CPU and memory) and what waits, by tier and workspace. The head asks the boss what to stop or what goes first, or records a card under auto mode. It stops nothing itself.
3. **A tie it cannot break.** At saturation, when two or more workspaces have `high` or `urgent` work queued, the notice says so, and the head asks the boss which goes first. His answer becomes a workspace default.

`prompts/head-run.md` gains about three lines for these, inside its word budget in `tests/prompts.test.ts`.

### 7. Measure

New `server.log` lines:

- `capacity-pressure level= load1= cores= memPct= swapMb=`, on each level change and every 10 minutes (about 15 KB a day; the log grows about 0.5 MB a day today).
- `admit-queued id= tier= points= session=`
- `admit-granted id= tier= waitedMs= level=`
- `admit-started id=`
- `admit-dropped id= why=`

`node cli.mjs capacity waits --since 24h` prints the wait per tier (p50, p95, max) and the hours spent at each level.

Targets to check after Phase 3:

| Tier | Target wait |
|---|---|
| urgent | 0 |
| high | p95 ≤ 30 minutes |
| normal | p95 ≤ 90 minutes |
| low | max ≤ 3 hours on days that leave red at least once an hour |

## Risks and evidence gaps

- **No load history in sb.** `server.log` records no load or capacity reading. `_device.json` holds only the latest minute. The 12-02 figures above come from the memory logs, not from sb. Phase 0 exists to fix this before any gate.
- **The memory signal is uncalibrated.** It is unclear how `kern.memorystatus_level` tracks swap thrash: it read 44 today with 12.9 GB swapped. The 25 % and 10 % figures need the Phase 0 week.
- **Which processes cost what is unknown.** sb marks the processes it owns (`STRAW_BOSS_OWNER`, `src/hygiene.ts`). Phase 0 can sample CPU and RSS per owner to show which main's commands load the machine. Whether `ps` can read that environment on macOS for every child is unverified.
- **Box 2's live budget and usage were not checked.** The figures 5 and 16 are the 2026-11-24 decision.
- **The validator is unverified.** It is not checked whether pi-todo-ledger's `todo:namespace` lets an extension own a scalar key like `metadata.priority`. If not, sb's existing `todo:guard` checks it instead.
- **Load lag.** load1 lags, so grants could still overshoot. One grant per minute at amber limits it.
- **Tier inflation by mains.** The validator and the per-main urgent count limit it. The `capacity waits` report shows the tier mix.
- **31 % of the MP cycle has no Linear priority** and reads `normal`.

## Phases

Each phase is one minor release of sb, ends with `npm run check` and `npm test`, and has one fresh-context review. Graph: single-loop per phase, sequential (each touches `capacity.ts` or `workercap.ts`).

### P0. Measure (no behaviour change)
- **Files:** `src/server/load.ts` (memory reading), `src/capacity.ts` (`pressureOf`, `DeviceCap.pressure`), `src/server/capwatch.ts` (log lines), `src/cli` (`capacity waits`); optional per-owner sampling.
- **Red tests:** `tests/pressure.test.ts`, a table of `pressureOf` over load, memory and a fake clock (enter after 3 minutes, leave after 10, amber in between); a capwatch test that the log line appears on a change and every 10 minutes, not every minute.
- **Measure:** one week of hours at red per day, on the Mac and Box 2.
- **Depends on:** none.

### P1. Priority and rank
- **Files:** `src/priority.ts` (new, pure: tiers, `rank`, workspace defaults), `src/capacity.ts` (`capTasksOf` reads `metadata.priority`; `Job.tier`), `src/pool/rule.ts` (`pickOffer` by rank), the board's line, the `todo:namespace` validator, `prompts/planning.md` (copy the ticket's tier).
- **Red tests:** a `rank` table; `pickOffer` takes a high item before an older normal one, and a low item that waited 120 minutes before a fresh high one; the validator refuses `urgent` outside the three sources.
- **Outside sb:** ttt and pi-team-work print the tier (their repositories).
- **Depends on:** D1, D2, D6.

### P2. Box queue
- **Files:** `src/workercap.ts` (refusal → ticket), `src/capqueue.ts` (new: tickets, grants), `src/server/capwatch.ts` (grants each tick), a `capacity_grant` intercom notice.
- **Red tests:** at a full budget, a normal launch queues and a later high launch is granted first; an unused grant returns once and drops after two; a ticket goes with its main.
- **Measure:** Box 2 waits per tier.
- **Depends on:** P1.

### P3. Mac red gate
- **Files:** `src/workercap.ts` (attended path at red), `src/pool/rule.ts` (no offers at red but urgent).
- **Red tests:** on an attended device, at red a normal worker queues, while urgent, scout, reviewer and resume pass; at green and amber everything passes; a grant comes only after the level leaves red.
- **Depends on:** P2, D3, D4, D5.

### P4. Spill and the head tower
- **Files:** `src/pool/place.ts` (skip the 5-minute wait at Mac red), the `capacity saturated` and 4-hour wait notices in capwatch, the head tool `capacity_priority`, `prompts/head-run.md`.
- **Red tests:** an `auto` item goes at once at red and after 5 minutes otherwise; one saturation notice per episode; `capacity_priority` writes a default with an end and refuses a call that is not the head tower's; a prompt word-budget test.
- **Depends on:** P3, D7, D8.

## Decisions for the boss

| # | Question | Options | Recommendation and why |
|---|---|---|---|
| D1 | Where does a piece of work's priority live, and who sets it? | A. A tier on each todo (urgent, high, normal, low), taken from the Linear ticket's priority and from your words; the head tower sets a workspace's default for a day when you say "MP first". B. Only a weight per workspace or project. C. The head tower ranks each waiting launch. | **A.** Most work already has a Linear priority, so code can order it with no tower. B is too coarse: inside one project, an urgent fix and a cleanup look the same. C wakes a tower for every launch, against "code first". |
| D2 | Who may mark work "urgent" (never waits)? | A. Only you: a turn you started yourself, a ticket marked Urgent in Linear, or the head tower passing on your words. B. Any main. C. No urgent tier; high is the top. | **A.** If any main could say urgent, everything would soon be urgent and the queue would mean nothing. C leaves your own requests stuck behind trains on a red machine. |
| D3 | What counts as "full load"? | A. Red at load 2 per core (28 on the Mac, the integrator's own figure) or under 10 % free memory, held 3 minutes; amber at 1 per core or 25 %. B. CPU load only. C. A count of workers or points. | **A**, with the memory figures checked after a week of measuring. Memory ran out on 12-01 (26 GB swap) before CPU told the story. C is the cap you ruled out. |
| D4 | What does your Mac do at full load? | A. New worker starts that are not urgent wait in a queue until the Mac leaves red; nothing running is stopped and there is no points cap. B. Only show it (board, notices), with no waiting. C. A also pausing running low-priority workers. | **A.** At load 123 on 12-02 a customer's webchat session dropped and the sb server lost runs. Holding new starts only while red is not a cap on how much you run. C freezes memory that the machine needs back and breaks model calls. |
| D5 | Is the "never waits" list right? Urgent work, scouts, reviewers and planners, worker resumes, tower runs, trains already in full gates, merges, deploys and deploy verify. | A. Yes, as listed; a launch in a turn you started is high (first in line) but still waits at red. B. As listed, plus every launch in a turn you started. C. As listed, plus all high work. | **A.** A boss turn often fans out several workers; letting all of them in at red is how the machine got to 123. You can still say "urgent" for the one that must go now. B is reasonable if you want your typed requests never held. |
| D6 | How does low-priority work avoid starving? | A. Aging: each hour of waiting raises it one tier, so low work beats newly arrived high work after 2 hours; anything waiting 4 hours is reported to its tower. B. A reserved share: every 4th start goes to the longest-waiting item. C. Turns across workspaces. | **A.** One rule with a clear bound (about 2 hours plus the queue ahead of it) that the log can check. B and C add a second mechanism and still need aging inside each share. |
| D7 | How do the Mac and the boxes share work? | A. Boxes keep their points budgets (5 and 16) and queue by priority; while the Mac is red, pool work marked `auto` goes to a box at once instead of after 5 minutes. B. No change across devices. C. sb also moves the Mac's queued workers to a box by itself. | **A.** It uses Box 2's room exactly when the Mac has none. C would move work whose worktree is on the Mac; the main can post it to the box itself, and the queue message tells it which box has room. |
| D8 | What does the head tower do? | A. It sets a workspace's priority from your words, with an end time, and it wakes only when the Mac has been red for an hour with important work waiting 30 minutes, to ask you what to stop or what goes first. B. It also reviews priorities on a schedule (for example hourly). C. No part; code only. | **A.** This is the "helps confirm priority" you asked for, without waking a tower when code can decide. B wakes it hourly for nothing on most days. C leaves no one to ask you when the machine is stuck. |
| D9 | In what order is it built? | A. Measure first for a week (no behaviour change), then priority, the box queue, the Mac gate, and spill with the head tower, one release each. B. Build it all in one release. | **A.** sb keeps no load history today, so the thresholds are guesses until the week of data. Each release has its own tests and can be judged by the measured waits. |

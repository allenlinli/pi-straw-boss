# Work priority and full load (2026-12-03)

Status: designed on `docs/priority-load` from `origin/main` 7dc48898 (0.135.0). P0 is built (branch `perf/server-p0`, for 0.136.0; [what was built](#p0-the-sb-servers-performance-no-scheduling-change) notes where it differs from §9); P1 to P5 are not implemented. The boss chose A for every row of [Decisions](#decisions) on 2026-12-03, and added notes on flow resilience, principled urgent marks, a local load monitor and the sb server's own performance; this revision folds them in. No decision is open. Amended on 2026-12-05 by [2026-12-05-load-gate.md](2026-12-05-load-gate.md): P4 comes before the P1 week, memory pressure joins the red signal, and heavy commands get machine-wide slots.

## Boss words (binding)

> 「再來就是資源分配、全負載機制，主塔台要協助確認工作優先性，但這比較複雜，不知道可以怎麼做，也不能讓低優先度的工作完全沒進展」 (2026-12-03)

> 「要注意「流動韌性」，要能簡單插單，並且不會把排序打亂。可能會需要做本機負載監控，也順代避免 sb server 被負載打壞（也看一下現在的 sb server 是否可能優化效能）。我可能給 「原則性的標示緊急」，並且這原則必須可撤銷、有期限。」 (2026-12-03, with D1–D9 all A)

> 「負載監測要注意，windows or linux 系統不要因為腳本無效就出狀況，並且一定要採取效能高的做法。現有 sb server 如果有效能問題或是提供空間，也很值得做」 (2026-12-03)

> 「也要注意優先性重排的時候，不要讓依賴鍊倒轉」 (2026-12-03)

> 「本來就不該有上限，我自己盯。只有無人塔台要有點數上限，而且不該寫死」 (2026-11-24, [capacity](2026-11-24-capacity.md#boss-words-binding))

> 「照建議：程式碼先轉，塔台只在找不到人時才醒（分段做）」 (2026-12-02, [tower-direct](2026-12-02-tower-direct.md))

So: code decides the order, and a tower wakes only for judgement. The attended Mac gets no points or count cap. Low-priority work keeps moving. An insert is one call and leaves the rest of the order alone. The boss's urgent marks are rules with an end, revocable, and on the board. The load monitor runs on every platform without scripts and fails soft. The sb server's own cost is cut first, as work worth doing on its own.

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
| 12-02 all day | see [§9](#9-the-sb-server-under-load) | 78 hello refusals, 7 bursts that dropped every tower's intercom identity, 7 intercom `listSessions` timeouts, one Herdr call timed out at 5 s | `server.log` |
| 12-02 20:26 | load ~35 | full test suites of other projects failed on timing ("load flakes") | memory 2026-12-02 |
| 12-02 night | load up to 123 | a customer webchat session (MP-6400) got its tool results 0.7–5.7 s late and disconnected | memory 2026-12-03 04:51 |
| 12-03 12:24 | load 26.8 / 33.2 / 34.0 on 14 cores; 19 points in 11 mains; swap 12.9 of 14.3 GB used 69 minutes after a reboot; `kern.memorystatus_level` 44 | 29 pi processes 8.3 GB RSS, 12 Claude bridge processes 2.4 GB, one next-server 2 GB, OrbStack 1.5 GB | this session: `uptime`, `sysctl`, `ps`, `_device.json` |
| 12-03 12:34 | load 34–36; the sb server (pid 14266, 0.134.0) | 14 min 44 s of CPU in 74 min 51 s of life (20 % of a core); 6.5 s in one 30 s window; RSS 257–500 MB inside 30 s | `ps -o pcpu,rss,time -p 14266`, sampled 6 times |

What competes:

- **Test suites, type-checks and builds that workers run.** These are the CPU and memory peaks. A full vue-tsc needs about 8 GB. sb gates none of them, except train steps that carry a `load` spec.
- **Train full gates.** They are already load-gated and locked.
- **The processes themselves.** Each pi is 300–470 MB, plus its Claude bridge child. Each worker, main and tower run adds a pair. On 12-02 the server spawned 358 tower runs (299 local, 34 ally, 25 head; p50 22 s, p90 70 s, 4.7 run-hours).
- **The sb server.** A fifth of a core and up to 500 MB at load 34, most of it in work that finds nothing to do ([§9](#9-the-sb-server-under-load)).
- **Model calls.** Light on CPU, but limited by quota, which is a separate resource: the pause seam already handles it, and this design leaves it alone.

Memory is as binding as CPU. The 12-01 thrash and today's swap both show it, and a stopped or slowed process does not give memory back.

## Design

### 1. Where priority lives

Each todo carries a tier in `metadata.priority`: `urgent`, `high`, `normal` (the default) or `low`. `points` uses the same convention. A todo made from a ticket also carries `metadata.ticket` (its id, such as `MP-6224`) and `metadata.labels` (the ticket's labels), so a mark (§2) can match it. These travel with the todo through a pool item, since `PoolTask.metadata` passes through (`src/pool/rule.ts`), and through a todo move.

| Source | Sets | How |
|---|---|---|
| The ticket | the todo's own tier, id and labels when a main creates it from a ticket | Linear 1 Urgent → `urgent`, 2 High → `high`, 3 Medium → `normal`, 4 Low → `low`, 0 None → `normal`. ttt and pi-team-work print them and the planning prompt copies them; ttt's change lives in its own repo. |
| The boss's own turn | `high` by default for a todo created in a turn the boss's input started | The boss-insert latch already knows interactive and RPC input ([boss-insert](2026-11-27-boss-insert.md)); the reminder it prints says so. |
| The head tower | a mark (§2) from the boss's words: "今天 MP 先", "MP-6224 相關都緊急" | the head tool `priority_mark` |
| Train steps | `high` | They unblock several cars at once. |

**Effective tier** = the highest of the todo's own tier and the tiers of every live mark that matches it. A mark only raises, never lowers, and sb never rewrites the todo's own tier, so when a mark ends the item is back at its own tier. (D1's "workspace default for a day" is a `high` mark on that workspace; under "MP 先" a `low` MP todo counts as `high` for the day, which is what "MP first" asks.)

`urgent` never waits (§4), so it must not inflate. A `todo:namespace` validator that sb registers for `priority` refuses `urgent` as a todo's own tier unless the turn was started by the boss's input or the ticket is Linear Urgent. The third source of D2, the head tower passing on the boss's words, is a mark. The capacity file counts urgent items per main, own and marked apart, so inflation shows on the board.

### 2. The boss's principled marks

A mark is a rule from the boss, not a flag on one item: 「MP-6224 相關都緊急」, 「今天 FE2 車班緊急」, 「今天 MP 先」.

**Who records it.** Only the head tower, from the boss's words, with the head tool `priority_mark`. The tool refuses a caller that is not the head tower, and refuses a mark without `why`, which quotes the boss verbatim. The tower turns words into a match: "相關" becomes the ticket and the related or child tickets it reads with ttt, listed by id, because code matches only what the mark lists.

**What it is.**

```json
{ "id": "m7", "tier": "urgent", "match": { "ticket": ["MP-6224", "MP-6225", "MP-6231"] },
  "until": "2026-12-03T15:59:59Z", "why": "「MP-6224 相關都緊急」", "by": "<head session>", "at": "2026-12-03T05:10:00Z" }
```

- `tier` is `urgent` or `high`; a mark only raises.
- `match` holds one or more keys; every key given must match, and the values inside one key are alternatives:
  - `project`: a project root; an item matches when its main's working folder is inside it (the `inside` test the pool and units already use).
  - `workspace`: a Herdr workspace id or its label.
  - `ticket`: exact ids (`MP-6224`) or prefixes ending in `*` (`MP-62*`), against `metadata.ticket`.
  - `label`: ticket labels (`FE2`), against `metadata.labels`.
  - So 「今天 FE2 車班緊急」 is `{project: moldplan-center, label: ["FE2"]}` or the FE2 train's workspace, whichever the tower can name.
- `until` is required. The tool refuses a mark with no end or an end in the past. When the boss names no end, the tower uses the end of that day in Taipei.

**Storage.** `<state dir>/capacity/_marks.json`: live marks, plus ended and revoked ones kept 7 days for the report. Written through the capacity module's atomic write.

**Matching.** `src/priority.ts` matches a mark against an item's metadata and its main's project and workspace. A mark is live while `now < until` and it is not revoked. That test is made at each read, so a mark stops matching at its end even before any tick sees it.

**The tool answers with what it matched**: `m7 urgent until 23:59 matches 3 queued launches, 5 todos, 1 pool item`. The tower tells the boss that count, so a match broader than he meant shows before it matters.

**Revoking.** At any time, by the head tower on the boss's word (`priority_mark {action: "revoke", id, why}`), or by the boss himself with `/boss mark` (lists the marks) and `/boss mark revoke <id>`. A revoked mark stops matching at once.

**On the board.** One line per live mark: `mark m7 urgent 「MP-6224 相關都緊急」 until 23:59 · 9 items`. The saturation notice (§7) lists the live marks too.

**When a mark ends or is revoked.** Each item it raised falls back to its own effective tier and keeps its place in the aging: its queue time does not change (§5), so it lands where its own tier and its wait put it, as if the mark had never been. A grant already given stays given. The capacity tick moves the mark to the history, logs `mark-ended id= why=expired|revoked items=`, and tells the head tower in one line.

### 3. What full load means

The load monitor (§8) samples once a minute and gives each device a pressure level from two signals:

- **CPU:** `load1 / cores` on macOS and Linux; on Windows, where `loadavg` is `[0,0,0]`, the busy share of all cores over the last minute (§8).
- **Memory:** the share of memory available, `process.availableMemory() / os.totalmem()` on macOS and Windows, `MemAvailable / MemTotal` from `/proc/meminfo` on Linux.

A signal that cannot be read counts as green (§8).

| Level | Enters when | Leaves when | Least time in it |
|---|---|---|---|
| green | — | — | — |
| amber | CPU ≥ 1 per core (14 on the Mac), or on Windows busy ≥ 85 %, or memory < 25 %, on 2 samples in a row | CPU < 0.85 per core (busy < 75 %) and memory ≥ 30 %, held 5 minutes | 5 minutes |
| red | CPU ≥ 2 per core (28 on the Mac, the integrator's own figure), or on Windows busy ≥ 97 %, or memory < 10 %, held 3 minutes | CPU < 1.75 per core (busy < 90 %) and memory ≥ 13 %, held 10 minutes; it leaves to amber, never straight to green | 10 minutes |

The gap between each enter and leave figure is the hysteresis, and the least time is a dwell: a level once entered holds for that long even if the readings clear at once. Together they keep the level from flapping while load hovers at a threshold. load1 swings and lags by about a minute, which is why the enter side holds too. The memory figures are a first guess that the measuring week (P1) calibrates. Points and worker counts are not a signal on the Mac (the boss's rule). On a box the points budget stays the cap, and pressure is a second reason to hold.

The level goes into the device row (`DeviceCap.pressure`), the board's device line, and `server.log`.

### 4. What happens at full load

sb controls four start points:

| Gate | What starts | Today |
|---|---|---|
| G1 | a `worker` subagent launch (`workercap.ts` `tool_call`) | unattended budget only |
| G2 | pool offers and claims (`pickOffer`, the claim's reservation) | oldest first |
| G3 | pool `auto` pushes to a box | after 5 minutes |
| G4 | a train step with a `load` spec | its own limit |

**Running work is never paused.** SIGSTOP keeps memory, which is the binding resource under swap. It breaks model streams and the hello windows (the 11-29 "no proof" refusals). The stale and lease clocks of a stopped worker keep running. The only lever on running work is a person's, through the saturation notice in §7.

**At red, a new start that is not exempt waits in a queue.** It is not refused for good:

- The G1 refusal answers with a ticket: `sb: this computer is under full load (load 34 on 14 cores, memory 8 % free); the launch of «mp6400-api» (normal) waits as 3rd of 5. Do other work; sb tells you when it may start, then call subagent again with the same name.` The ticket is written to `<state dir>/capacity/_queue/<id>.json`: session, worker name, own tier, points, todo uid, time queued.
- At each tick, while the level is not red, the server grants tickets in queue order (§5): one per minute at amber, up to three at green. A grant goes to the main as an intercom notice and holds for 10 minutes. The main's next `subagent` call with that name passes and its reservation takes the grant's points. A grant left unused goes back to the queue with its queue time kept, and two unused grants drop the ticket.
- A ticket goes when its main is no longer live, or its todo completes or is deleted.
- G2 offers and G3 pushes take the same order. At red the server offers no pool item to a Mac main except an urgent one.

**Never waits, on any device** (D5 A):

- an `urgent` launch: an urgent own tier or a live urgent mark;
- scouts, planners, reviewers and visual testers (already exempt from the cap);
- a resume of a worker;
- tower runs and a main's own turns;
- a train step past its load wait, so full gates already running, merges, deploys and deploy verify (which carry no `load` spec).

A launch in a turn the boss's input started is `high`: first in the queue, but it still waits at red.

On a box, today's refusal at a full budget becomes the same ticket and grant, ordered by the queue key instead of by whoever retries first.

### 5. Order, aging and inserts (flow resilience)

Every queued thing (ticket, pool item, `auto` item) is ordered by one key, fixed when it enters the queue:

```text
key(q) = (due(q), queuedAt(q), id(q))      ascending
due(q) = queuedAt(q) − 60 min × base(tier(q))
base:   high 3, normal 2, low 1           (urgent never queues)
```

`queuedAt` is the ticket's time, or the pool item's post time; `tier` is the effective tier (§1).

**This is the aging of D6, written so that time cannot reorder it.** The earlier form, `score = base + minutes waited / 60`, ranks two items the same way at every moment: `score_i > score_j` ⟺ `base_i + (now − t_i)/60 > base_j + (now − t_j)/60` ⟺ `t_i − 60·base_i < t_j − 60·base_j`, and `now` cancels. So the order is a fixed sort on `due`, an item ages without anything being recomputed, and the bound stays: a `normal` item queued 60 minutes ago ties a fresh `high` one (and wins on `queuedAt`), and a `low` item that has waited 120 minutes is ahead of every `high` item that arrives after it. A low item waits at most about 2 hours plus the time the items queued before it take, as long as slots open.

**An insert is one call** and places one item:

| Who | Call |
|---|---|
| A main, for a todo | `todo` update of `metadata.priority` (the queued ticket takes it at the next tick, or at once on the main's next `subagent` call) |
| A main, for a pool item | `pool {action: "post", …, priority}` on post, or `pool {action: "priority", id, tier}` later (poster only) |
| The boss | his words to the head tower, which records a mark (§2): a single ticket is `match: {ticket: ["MP-6400"]}` |

**Why an insert never reorders the rest.** The key of an item depends only on its own `queuedAt`, `tier` and `id`, and on the keys of the items that wait on it (below). An insert adds one key, and changing one item's tier (an insert, a mark that starts or ends) changes only that item's key and the keys of its prerequisites. For any two items outside that chain the comparison reads none of the changed fields, so their relative order is the same before and after. A high item inserted at 12:00 lands ahead of the normal items queued after 11:00 and the low ones queued after 10:00, and behind everything older. Nothing else moves, and no one's wait restarts: `queuedAt` survives a tier change, a mark's end, and an unused grant.

**Dependency chains never invert.** A reorder must never put a dependent ahead of what it waits on, nor leave a prerequisite starving behind other work while a higher item waits on it (priority inversion). Dependencies come from todo `blockedBy`, pool `after`, and a ticket's `blockedBy` carried into its queued launch.

- **A blocked item is never granted.** An item with an unfinished prerequisite keeps its key and its `queuedAt`, so it ages, but a grant skips it; the grant goes to the next item in order.
- **A prerequisite stands in its dependents' place:** `key*(p) = min(key(p), key*(d) for every queued or blocked d that waits on p)`, taken transitively. Ordering uses `key*`. So a prerequisite is always ordered at or before every item that waits on it, and a low-tier prerequisite of a high or marked item moves up with it instead of starving.
- **Urgent passes down the chain.** A prerequisite of an urgent item counts as urgent, so it never queues either.
- **Inheritance raises only, and ends with the dependency.** When the dependent finishes, drops, or stops waiting on `p`, `p` returns to its own key, keeping its `queuedAt`, as when a mark ends.
- **Cycles:** todo already refuses them. A cycle across pool `after` is cut at the item with the oldest `queuedAt`, logged once as `priority-cycle`, and its members are ordered by their own keys.
- `key*` is computed in the pure `orderKey` over the queue's dependency graph, in O(items + edges) per look, with no live state, so it is as stable as `key`.

**No thrash from inserts or load:**

- An insert never takes back a grant already given; it waits for the next grant.
- Grants are paced by the level, which has hysteresis and a dwell (§3), and at most one grant a minute at amber.
- The earlier tie-break "the workspace with fewer points in use" is dropped: it read live state, so it could reorder items between two looks. Ties on `due` go to `queuedAt`, then `id`, which never change.

Two notices cover a queue that does not move because the machine stays red: a ticket that has waited 4 hours raises one notice to its workspace tower (repeated every 4 hours), and the saturation notice in §7 goes to the head tower.

The same `orderKey` function, in the pure module `src/priority.ts`, orders `pickOffer` (directed items still first), the grants, and the `auto` pushes.

### 6. Across devices

- **The attended Mac** has no points cap. It queues at red only (D4).
- **Boxes** keep their points budget (5 and 16) and queue by the key. A box's own red level holds as well.
- **Spill.** While the Mac is red, an `auto` pool item skips its 5-minute local wait and goes at once to a box with room (`autoLook`, the same room test as `held-room`). A Mac main's queued launch does not move by itself, since its worktree is on the Mac. The refusal text names the box with room, and the main may post the work there with `pool {action: "post", device}`.
- A box never spills back to the Mac.

### 7. The head tower's part

Code decides the order, the aging and the admission. The head tower wakes for three things:

1. **The boss's words about priority.** It is already awake for his message. It records a mark (§2) with an end, quoting his words, tells him what it matched, and revokes a mark when he says so. It never ranks single launches.
2. **Saturation.** The Mac has been red for 60 minutes and a `high` or `urgent` start has waited 30 minutes. The server then sends one `capacity saturated` notice per episode to the head tower and the standing main, listing what runs (mains, points, the top five processes by CPU and memory), what waits by tier and workspace, and the live marks. The head asks the boss what to stop or what goes first, or records a card under auto mode. It stops nothing itself.
3. **A tie it cannot break.** At saturation, when two or more workspaces have `high` or `urgent` work queued, the notice says so, and the head asks the boss which goes first. His answer becomes a mark.

`prompts/head-run.md` gains about four lines for these, inside its word budget in `tests/prompts.test.ts`.

### 8. The local load monitor

One sampler, inside the sb server, feeds the pressure level (§3), the board and the measuring week.

**Where it runs: in the sb server process, on its main thread, on an unref'd 60-second timer.** Not in a separate process, because:

- A separate process needs its own install and supervision on each platform (launchd, systemd, a Windows scheduled task) and its own script; a script that breaks on one platform is exactly the failure the boss ruled out. The server already runs on macOS, Linux and Windows and already owns the capacity watch, the state folder and the log.
- What it reads costs microseconds, so it cannot load the server.
- A server that stalls is still seen: the event-loop delay histogram (`perf_hooks.monitorEventLoopDelay`, native, no allocation per sample) keeps the longest stall, and the next sample shows it with the gap in its timestamps. A worker thread would keep sampling through a stall but costs a V8 isolate of several MB of headroom for little more.
- The cost of being in-process: no samples while the server is down. Restarts take seconds and are in `server.log` (`start`, `exit`), so the gap is visible.

**What it reads, per platform, with no shell and no spawned command per sample:**

| Reading | macOS | Linux | Windows |
|---|---|---|---|
| CPU | `os.loadavg()[0] / os.availableParallelism()` | same | `loadavg` is `[0,0,0]`: busy share = 1 − Δidle / Δtotal over the summed `os.cpus()` times since the last sample, two numbers kept between samples |
| Memory available | `process.availableMemory() / os.totalmem()` (Node ≥ 22, which pi requires: `>=22.19.0`) | `MemAvailable / MemTotal` from one async read of `/proc/meminfo` (about 1.5 KB) | `process.availableMemory() / os.totalmem()` |
| Swap | `sysctl -n vm.swapusage` through `execFile` (no shell, 2 s timeout), at most once every 10 minutes, for the log only | `SwapTotal − SwapFree` from the same `/proc/meminfo` read | unknown |
| The server itself | `process.cpuUsage()` delta, `process.memoryUsage.rss()`, event-loop delay p99 and max (then reset) | same | same |

Why these are cheap: `os.loadavg`, `os.totalmem`, `process.availableMemory`, `process.cpuUsage` and `memoryUsage.rss` are single syscalls behind libuv. `os.cpus()` is one call that returns a small object per core; on Windows libuv also reads each processor's name and speed from the registry inside that call, so it is the dearest reading there, once a minute. On this Mac at load 34, `loadavg`, `freemem`, `totalmem`, `cpus` and `availableMemory` together took 43 µs a sample (1,000 samples timed). One `sysctl` spawn took 17 ms of wall time, mostly in the child, which is why swap is read every tenth sample only and never gates. `os.freemem()` is not used on macOS: it counts only free pages (0.18 GB at the moment `availableMemory` read 10.6 GB of 48).

**Expected cost:** well under 0.01 % of a core: about 50 µs of CPU and one appended line of about 300 bytes a minute, plus one 17 ms spawn every 10 minutes on macOS. No buffers grow: the Windows CPU delta keeps two numbers, and the delay histogram is reset each sample.

**Fails soft.** Each reading is taken in its own `try`. A reading that throws, returns a non-finite number, or does not exist on the platform is `unknown`. An unknown signal counts as green for the level and never blocks a start, and it is logged once per server run (`load-metric-unknown metric=swap platform=win32 why=…`). A sample still running when the next is due is skipped, not stacked. The sampler never throws out of its timer, so a reading that fails cannot crash the server. The 12-03 numbers (`availableMemory` 22 % while `kern.memorystatus_level` read 44) show the memory share still needs its calibration week, which is why its thresholds are a first guess.

**Where the samples go.** One JSON line a minute to `<state dir>/capacity/load/<YYYY-MM-DD>.jsonl` (`t, load1, cores, busyPct, memPct, swapMb, level, serverCpuPct, serverRssMb, lagP99Ms, lagMaxMs`), about 430 KB a day, kept 14 days. The capacity watch reads the latest sample instead of its own `loadavg`. A `server-health` line goes to `server.log` when the server's event-loop delay passes 1 s in a minute.

### 9. The sb server under load

The boss asked that the server not be broken by load, and that its own performance be improved where there is room. Optimizing it is worth doing on its own, so it is phase P0, before any gate. All numbers below were read without touching the running server: its log, its state files, `ps` on its pid and its children, and timed runs of the same commands it spawns.

#### What hurt it on 12-02 (UTC in the log, Taipei in brackets)

- **78 hello refusals ("no proof")**, worst 08–09 UTC (16–17) with 22 and 14 UTC (22) with 14.
- **7 bursts that dropped every tower's intercom identity at once** (`tower-lost-intercom` × 34: 06:44, 08:44, 08:49, 08:53, 09:01, 09:14, 16:13), and 5 losses of the server's own intercom connection. At 08:49:57 the re-registration of all five tower identities failed with `write EPIPE`, a write to the connection that had just closed. The pi-intercom client sends a heartbeat every 30 s and drops the connection when no answer comes within 5 s (`pi-intercom/broker/client.ts:46-54`). All five going together means the broker or the server stalled past that window; the log does not say which.
- **7 `dead-sweep-failed "List sessions timeout"`** (08:42 to 18:24) and one `herdr workspace.report_metadata failed: timeout no answer within 5000 ms` (08:42:41).
- **The server made more work for itself:** 1,620 `procs-hello` came from 563 owners, so 1,057 were repeats. A pi says hello again when its 30 s beat fails (`src/hygiene.ts:250`), and every hello reads the whole process table, so a slow server gets more full reads exactly when it is slow.

#### Hot spots, ranked by expected gain

| # | Hot spot | Evidence | Change | Expected gain |
|---|---|---|---|---|
| S1 | Each reap reads the environment of every process on the machine | 577 reaps on 12-02, 537 of them (93 %) with `targets=0`. Each runs `ps -E -ww` over all non-zombie pids for the owner marker (`src/server/procs.ts:213`, `src/procs/marker.ts:39`, chunks of 100): 735 of this account's processes now, 8 spawns, **1.4 MB** of text parsed on the main thread (the `ps` alone took 0.21 s at load 34). The server's RSS went 257 → 500 → 310 MB while reaps ran at 04:33:30–04:34:38 UTC. About 0.8 GB of text parsed a day. | Cache each process's marker by (pid, start time, comm): its starting environment does not change, and a new `comm` shows an exec. A reap reads only pids not in the cache, and the cache drops pids that left the table. A "no marker" read within 2 s of a process's start is not kept: it may have been read between its fork and its exec. | Per reap: from ~735 pids, 8 spawns and 1.4 MB to the processes new since the last read (tens), one spawn, tens of KB. The largest cut in CPU and in transient memory. |
| S2 | Full process-table reads | ≥ 23 `ps` spawns by the server in a 70 s watch of its children (one every 3 s). Sources: the procs tick every 10 s (`procs.ts:19`, `ps -A`, 941–1,467 rows), each hello (`:341`, 1,620 a day), each reap (`:197`). The slow-tick switch (30 s when a tick takes over 1 s) is decided once, at start (`:331-333`): 687 ms for 1,467 processes at 12-02 16:12, and a tick that turns slow later stays at 10 s. `procs/owners.json` (14 KB) was rewritten 13 times in 120 s. | A hello that names its start time takes it from the last table when the pid is there with that time, and a live owner's repeated hello is not checked against the protected set again (every reap still spares that set); a hello without a start time, or of a newer pid, gets a fresh table. The tick measures itself every time: 30 s while the last tick took over 1 s, back to 10 s after 10 fast ticks (the amber and red levels join this rule in P1). `owners.json` is saved at most once a minute, and at the server's exit, unless an owner was added or ended or a snapshot adopted a new orphan, which are written at once. | `ps -A` from ~20 a minute to ≤ 6 (≤ 2 at amber or red); no feedback from failed beats; ~12 fewer file rewrites a minute. |
| S3 | Herdr and intercom reads on timers | While auto mode is on, the backstop reads the whole net every 5 s (`src/server/main.ts:846`, `src/server/autoback.ts:39`) before it knows whether any dialog is open; 12-03 03:15 logged its `pane.list` failure every 5 s. A reading is intercom `listSessions` plus Herdr `pane.list` and `workspace.list`: two requests, because the server passes `run` to `headlessConfig`, which then builds `worldOf(run)` (`src/server/headless.ts:15`), although `herdrWorld` answers both with one `session.snapshot` and its own comment says timers should (`src/herdr.ts:169-178`). The pane list is 39 KB of JSON now. The dialog forwarder (15 s) and the GUI pages read through two separate net sources (`src/server/guihost.ts:246`, `:398`), each keeping its own copy. | The server's world is `herdrWorld(call)`. The backstop reads only when the hub has a dialog open past 30 s. One net source serves the backstop, the forwarder and the pages, and a reading younger than 2 s is shared. | With no dialog open: 24 Herdr requests and 12 `listSessions` a minute → 0. Otherwise one request per reading, one net copy in memory instead of two. |
| S4 | Intercom identity loss under load | The 7 bursts and the EPIPE above. | The server's own intercom client gets a 20 s heartbeat answer window (`PI_INTERCOM_LIVENESS_TIMEOUT_MS`, which pi-intercom caps at its 30 s interval). Tower identities register again only on the connection that `intercom-connected` reports, never on the closed one. `intercom-lost` logs why (heartbeat timeout, socket close, refused). | No loss while answers are 5–20 s late, no EPIPE burst, and the next incident says which side stalled. |
| S5 | A synchronous spawn on the main thread | `startOf` runs `execFileSync("ps -o lstart= -p <pid>")` with a 2 s timeout on macOS and Linux (`src/startof.ts:44`, `:85`), called from car registration (now `register` and `who` in `src/server/carregistration.ts`; 82 `cars-register` in the log) and record checks (`main.ts:233`, `:240`, `:597`). | On macOS and Linux `startedLater` and `startedOrWait` read through an async `ps` (one in flight per pid, nothing kept, since a pid is reused), and the car book awaits it. The sync `startOf` stays for pi sessions, for the server's record checks in `main.ts` (they call it only when another process's record is found, at a start or a takeover) and for a run's pid-reuse check (once per lost window). | No main-thread block of up to 2 s per call. |
| S6 | Workers' heavy commands compete with the control plane at equal priority | 12-02 night: load 123, webchat answers 0.7–5.7 s late; hello answers 3–8 s. The server cannot raise its own priority without root. | The subagent host's launch script for a `worker` renices its own shell to 10 (`renice -n 10 -p $$`, failures ignored) before it starts pi on macOS and Linux; the test suites, builds and type-checks it runs inherit it. Windows is unchanged (no line). Mains, towers, the broker and the sb server keep normal priority. `capacity.workerNice: 0` turns it off. | Under contention the scheduler serves the server, the broker, the towers and interactive sessions first. On an idle machine niced work runs at full speed, so this is no cap. |
| S7 | No record of the server's own cost | Only the first procs tick's cost is logged (`procs-tick-cost`), and nothing records CPU, RSS or event-loop delay. | A cost meter around each periodic job (count and total ms), written as one `server-cost` line every 10 minutes with the five dearest jobs, plus the server-health readings of §8. | Confirms S1–S3 before and after, and points at the next hot spot. |

Checked and left alone: `server.log` grows about 0.5 MB a day (6,258 lines on 12-02) and rotates at 5 MB; `link/link.log` about 0.1 MB a day. The large JSON files (`trains/moldplan-center/moldplan-frontend-2.json` 211 KB, `logbook.json` 92 KB, `carbook/book.json` 84 KB, `tower/w15X/linkwaits.json` 68 KB) were not rewritten in a 2-minute watch at 5-second steps; only `procs/owners.json` (S2) and the small capacity, pool and stall files were. The record touch reads `server.json` (698 bytes) every 2 s; that is cheap and stays.

Targets after P0, read from the §8 samples at load ≤ 2 per core: server CPU ≤ 5 % of a core averaged over an hour, RSS steady under 350 MB, event-loop delay p99 under 100 ms, and no `tower-lost-intercom` burst. The 12-03 baseline is 20 % and 257–500 MB.

### 10. Measure

New `server.log` lines:

- `capacity-pressure level= load1= cores= busyPct= memPct= swapMb=`, on each level change and every 10 minutes.
- `load-metric-unknown metric= platform= why=`, once per metric per server run.
- `server-health lagMaxMs= cpuPct= rssMb=` when the event-loop delay passed 1 s in a minute, and `server-cost` every 10 minutes.
- `mark-set id= tier= until= items=`, `mark-ended id= why= items=`.
- `admit-queued id= tier= points= session=`, `admit-granted id= tier= waitedMs= level=`, `admit-started id=`, `admit-dropped id= why=`.

`node cli.mjs capacity waits --since 24h` prints the wait per tier (p50, p95, max) and the hours spent at each level; `node cli.mjs capacity load --since 24h` prints the hourly load, memory, swap and server-health from the samples.

Targets to check after P4:

| Tier | Target wait |
|---|---|
| urgent | 0 |
| high | p95 ≤ 30 minutes |
| normal | p95 ≤ 90 minutes |
| low | max ≤ 3 hours on days that leave red at least once an hour |

## Risks and evidence gaps

- **No load history in sb yet.** `server.log` records no load or capacity reading, and `_device.json` holds only the latest minute. The 12-02 load figures come from the memory logs. P1 fixes this before any gate.
- **The memory signal is uncalibrated.** At the same moment `process.availableMemory()` read 22 % and `kern.memorystatus_level` 44, with 12.9 GB swapped. The 25 % and 10 % figures need the P1 week.
- **Which side stalled on 12-02 is unknown.** The intercom bursts fit both a broker stall and a server stall. S4's close reason and the server-health line settle it next time.
- **The server's CPU is not yet attributed.** The 20 % is measured; the split among S1–S3 is inferred from spawn counts and sizes. S7 measures it first in P0.
- **Marker cache and exec.** A process that execs keeps its pid and start time; the cache key includes `comm` to see it. A "no marker" read within 2 s of a process's start is not cached, so a read made between a fork and its exec is made again. A reap whose kill set comes out empty is not reread uncached: 93 % of reaps find nothing, so that would undo most of S1. An exec to the same program name with a new environment long after the start is the case left.
- **Windows CPU.** The busy share saturates at 100 % and does not show a queue, so Windows red rests more on memory. The cost of `os.cpus()` on Windows is to be measured in the Windows VM in P1.
- **Box 2's live budget and usage were not checked.** The figures 5 and 16 are the 2026-11-24 decision.
- **The validator is unverified.** It is not checked whether pi-todo-ledger's `todo:namespace` lets an extension own a scalar key like `metadata.priority`. If not, sb's existing `todo:guard` checks it instead.
- **Broad marks.** An urgent mark that matches much work lets all of it pass red. The match count in the tool's answer and on the board shows it, and the boss can revoke it at once.
- **Load lag.** load1 lags, so grants could still overshoot. One grant per minute at amber and the red dwell limit it.
- **Tier inflation by mains.** The validator and the per-main urgent count limit it. The `capacity waits` report shows the tier mix.
- **31 % of the MP cycle has no Linear priority** and reads `normal`.

## Phases

Each phase is one minor release of sb, ends with `npm run check` and `npm test`, and has one fresh-context review. Graph: single-loop per phase, sequential (P0 and P1 both touch `procs.ts` or `capwatch.ts`; later phases touch `capacity.ts`, `workercap.ts` and `pool/rule.ts`). The order follows D9 A with the boss's 12-03 notes: the server's own performance first, then measuring with the load monitor, then priority and marks, the box queue, the Mac gate, and spill with the head tower.

### P0. The sb server's performance (no scheduling change)
- **Files:** `src/server/costmeter.ts` (new, S7) and its use around the timers in `src/server/main.ts`; `src/procs/marker.ts` and `src/server/procs.ts` (S1, S2); `src/server/headless.ts`, `src/server/autoback.ts`, `src/server/guihost.ts` (S3); the server's intercom connect and tower registration in `src/server/toweridentity.ts` and `main.ts` (S4); `src/startof.ts` (S5); the subagent host's worker launch line and `config.json` `capacity.workerNice` (S6).
- **Red tests:** a reap with a fake `ps` asks for the environment of new pids only, and a pid whose `comm` changed again; a hello whose pid is in the last table spawns no `ps -A`; the tick goes to 30 s after one slow tick and back after 10 fast ones; `owners.json` is written once over 6 ticks with no owner change; the backstop with no open dialog makes no net read; the server's world makes one `session.snapshot` request per reading; two reads within 2 s share one reading; tower identities register on the new connection after a loss and never write to the old one; `startOf` on macOS and Linux does not block (a fake slow `ps` leaves a 10 ms timer on time); a worker launch line carries `nice -n 10` and none with `workerNice: 0`; the cost meter writes one `server-cost` line per 10 minutes on a fake clock.
- **Measure:** the S7 line and the targets of §9 on the Mac after one day.
- **Built (branch `perf/server-p0`):** S1 to S7 as in §9's table, with these differences from the first design: S1 keeps no "no marker" read made within 2 s of a start, instead of rereading after an empty kill set; S2 has no amber or red rule yet (P1); S3's backstop and dialog forwarder share the pages' net source through a reading that skips what only the page draws, and a page still reads afresh; S4 marks the 20 s window it set (`STRAW_BOSS_LIVENESS_SET`), and a headless tower run keeps pi-intercom's default; S5 leaves the sync record checks of `main.ts` and the run's pid-reuse check; S6 makes no change on Windows. The S7 line also carries the longest event-loop stall.
- **Depends on:** none.

### P1. Measure: the load monitor (no gate)
- **Files:** `src/server/loadsampler.ts` (new: readings per platform, fail-soft, the day files), `src/server/load.ts` (memory, swap and Windows busy readings), `src/capacity.ts` (`pressureOf` with hysteresis and dwell, `DeviceCap.pressure`), `src/server/capwatch.ts` (reads the latest sample, log lines), `src/server/cli.ts` (`capacity waits`, `capacity load`); optional per-owner CPU from the procs tick's table.
- **Red tests:** `tests/pressure.test.ts`, a table of `pressureOf` over load, busy share, memory and a fake clock: enter red after 3 minutes, leave only below 1.75 per core held 10 minutes and only to amber, a level held for its dwell even when readings clear, and no change while readings hover between the enter and leave figures; `tests/loadsampler.test.ts`: on fake `win32` the CPU comes from `os.cpus()` deltas and swap is unknown, on fake `linux` from `/proc/meminfo` text, a reading that throws is unknown and counts as green and is logged once, an overlapping sample is skipped, a day file rolls at midnight and files older than 14 days go.
- **Measure:** one week of hours at each level per day, on the Mac and Box 2; calibrate the memory figures; the Windows `os.cpus()` cost in the Windows VM.
- **Built (branch `feat/load-monitor`, for 0.137.0):** as above, with these differences: the sampler starts with the capacity watch in `src/server/capops.ts` (main.ts unchanged) and reads its own window of the server's one event-loop histogram, the cost meter's (20 ms, 3,000 wakeups a minute; a second histogram would have added 600 to 3,000 more, review F002); on Linux a `/proc/meminfo` without `MemAvailable` falls back to `process.availableMemory()`, logged once; the macOS swap value is carried between its 10-minute reads; the capacity watch takes a sample under 5 minutes old and else its own `loadavg`. Not built: S2's slower procs tick at amber and red, and the per-owner CPU. On this Mac at load 66 a sample took 0.37 ms of CPU with its file append (1,000 timed); a line is about 170 bytes.
- **Depends on:** P0.

### P2. Priority, order and marks
- **Files:** `src/priority.ts` (new, pure: tiers, effective tier, `orderKey`, mark matching), `src/capacity.ts` (`capTasksOf` reads `metadata.priority`, `ticket`, `labels`; `Job.tier`), `src/pool/rule.ts` (`pickOffer` by `orderKey`), `src/pool/tool.ts` (`priority` on post, the `priority` action), the marks store `capacity/_marks.json`, the head tool `priority_mark`, `/boss mark`, the board's mark and device lines, the `todo:namespace` validator, `prompts/planning.md` (copy the ticket's tier, id and labels), `prompts/head-run.md` (marks).
- **Red tests:** an `orderKey` table; a property test that for random queues, inserting one item or changing one item's tier leaves the relative order of every item outside its prerequisite chain unchanged; a property test that for random dependency graphs no grant goes to an item with an unfinished prerequisite and every prerequisite's `key*` is at or before each dependent's; a low prerequisite of a high item is granted before an older normal item; a prerequisite of an urgent item passes the red gate; when the dependent drops, the prerequisite returns to its own key with its `queuedAt`; a pool `after` cycle is cut once and logged; `pickOffer` takes a high item before an older normal one, and a low item that waited 120 minutes before a fresh high one; a mark raises matching items, never lowers, stops matching at `until` without a tick, and on revoke; an item whose mark ended keeps its `queuedAt`; `priority_mark` refuses a caller that is not the head tower, a mark without `until` or `why`, and a tier below `high`; the validator refuses an own `urgent` outside its two sources.
- **Outside sb:** ttt and pi-team-work print the tier, id and labels (their repositories).
- **Depends on:** P1, D1, D2, D6.

### P3. Box queue
- **Files:** `src/workercap.ts` (refusal → ticket), `src/capqueue.ts` (new: tickets, grants by `orderKey`), `src/server/capwatch.ts` (grants each tick), a `capacity_grant` intercom notice.
- **Red tests:** at a full budget, a normal launch queues and a later high launch is granted first; an insert does not take back a grant already given; an unused grant returns once with its `queuedAt` and drops after two; a ticket goes with its main.
- **Measure:** Box 2 waits per tier.
- **Depends on:** P2.

### P4. Mac red gate
- **Files:** `src/workercap.ts` (attended path at red), `src/pool/rule.ts` (no offers at red but urgent).
- **Red tests:** on an attended device, at red a normal worker queues, while an urgent one (own or marked), scout, reviewer and resume pass; at green and amber everything passes; a grant comes only after the level leaves red, one a minute at amber.
- **Depends on:** P3, D3, D4, D5.

### P5. Spill and the head tower
- **Files:** `src/pool/place.ts` (skip the 5-minute wait at Mac red), the `capacity saturated` and 4-hour wait notices in capwatch (with the live marks), `prompts/head-run.md`.
- **Red tests:** an `auto` item goes at once at red and after 5 minutes otherwise; one saturation notice per episode, listing the live marks; a prompt word-budget test.
- **Depends on:** P4, D7, D8.

## Decisions

The boss chose A for every row on 2026-12-03. His notes of the same day refine three of them, as folded in above:

- D1 and D2: the head tower's "workspace default for a day" and its passing on of "urgent" are both principled marks (§2), which must carry an end, can be revoked at any time, and are listed on the board.
- D6: aging is written as the fixed key of §5, so inserts and time never reorder the queue.
- D9: the order gains P0, the sb server's own performance, before measuring; measuring (now P1) adds the local load monitor.

| # | Question | Options | Decided |
|---|---|---|---|
| D1 | Where does a piece of work's priority live, and who sets it? | A. A tier on each todo (urgent, high, normal, low), taken from the Linear ticket's priority and from your words; the head tower sets a workspace's default for a day when you say "MP first". B. Only a weight per workspace or project. C. The head tower ranks each waiting launch. | **A**, 2026-12-03. Most work already has a Linear priority, so code can order it with no tower. B is too coarse; C wakes a tower for every launch. |
| D2 | Who may mark work "urgent" (never waits)? | A. Only you: a turn you started yourself, a ticket marked Urgent in Linear, or the head tower passing on your words. B. Any main. C. No urgent tier; high is the top. | **A**, 2026-12-03. If any main could say urgent, everything would soon be urgent. |
| D3 | What counts as "full load"? | A. Red at load 2 per core (28 on the Mac, the integrator's own figure) or under 10 % free memory, held 3 minutes; amber at 1 per core or 25 %. B. CPU load only. C. A count of workers or points. | **A**, 2026-12-03, with the memory figures checked after the measuring week. |
| D4 | What does your Mac do at full load? | A. New worker starts that are not urgent wait in a queue until the Mac leaves red; nothing running is stopped and there is no points cap. B. Only show it (board, notices), with no waiting. C. A also pausing running low-priority workers. | **A**, 2026-12-03. |
| D5 | Is the "never waits" list right? Urgent work, scouts, reviewers and planners, worker resumes, tower runs, trains already in full gates, merges, deploys and deploy verify. | A. Yes, as listed; a launch in a turn you started is high (first in line) but still waits at red. B. As listed, plus every launch in a turn you started. C. As listed, plus all high work. | **A**, 2026-12-03. |
| D6 | How does low-priority work avoid starving? | A. Aging: each hour of waiting raises it one tier, so low work beats newly arrived high work after 2 hours; anything waiting 4 hours is reported to its tower. B. A reserved share: every 4th start goes to the longest-waiting item. C. Turns across workspaces. | **A**, 2026-12-03. |
| D7 | How do the Mac and the boxes share work? | A. Boxes keep their points budgets (5 and 16) and queue by priority; while the Mac is red, pool work marked `auto` goes to a box at once instead of after 5 minutes. B. No change across devices. C. sb also moves the Mac's queued workers to a box by itself. | **A**, 2026-12-03. |
| D8 | What does the head tower do? | A. It sets a workspace's priority from your words, with an end time, and it wakes only when the Mac has been red for an hour with important work waiting 30 minutes, to ask you what to stop or what goes first. B. It also reviews priorities on a schedule (for example hourly). C. No part; code only. | **A**, 2026-12-03. |
| D9 | In what order is it built? | A. Measure first for a week (no behaviour change), then priority, the box queue, the Mac gate, and spill with the head tower, one release each. B. Build it all in one release. | **A**, 2026-12-03, with P0 (the server's performance) placed first by his notes. |

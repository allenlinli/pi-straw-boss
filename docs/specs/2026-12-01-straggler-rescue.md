# Stragglers: a subagent run that stopped unseen is offered back to its main (2026-12-01)

Status: spec only, nothing implemented. Base `origin/main` a465f829 (0.131.0). Todo #203.

## 摘要（給老闆）

**問題。** 有些子 agent 跑到一半就沒了：它沒交報告，main 也沒取消、沒暫停它。常見的原因有三種：main 的 pi 重開過（重開機、Herdr 重啟、pi 當掉再開），所以 main 已經不記得它；它的窗格被人手動關掉；或有人在別的窗格自己打 `pi --session` 把它叫起來，結果它不再算是 main 的子 agent。目前 sb 自己的子 agent 系統遇到這種情況什麼都不做，main 永遠等不到它，也不知道該去救。

**做法。** main 每次啟動時，sb 會檢查這個 main（以及它交棒或輪替前的上一任）派出去的子 agent，找出「沒交報告、也沒有程式在跑它」的。確認兩次、間隔一分鐘後，sb 發一則通知給這個 main：哪幾個停了、各自是什麼角色、綁哪個 todo、停在哪一步、哪些東西已經沒了（monitor、loop、背景工作），然後附上一行現成的呼叫。main 決定要不要救；要救的話照抄那一行，子 agent 就以原本的角色、模型、思考層級、工具、資料夾、todo 回來，仍然是這個 main 的子 agent。每個掉隊的子 agent 只通知一次，`/reload` 也不重複。

**順便處理的情況。**
- main 不在時已經做完的子 agent：它的報告直接送回 main，不用救。
- main 不在時還在跑的子 agent：sb 幫忙盯著，做完就把報告送回 main。
- Herdr 重啟後，子 agent 窗格裡自動跑起來的「空殼 pi」（沒有子 agent 功能，永遠不會交報告）：main 決定救的話，sb 先關掉那個空殼窗格，再以原角色叫回來。
- 有人手動在別的窗格打 `pi --session` 叫起來的：sb 只告訴 main「它在哪個窗格被人開著」，不關、不搶；等那個 pi 結束後才提供救援。

**限制。** 超過 24 小時沒動靜的不提供救援；同一個子 agent 救回後十分鐘內又停兩次，就不再提供救援，請 main 重新派一個；老闆用 `/boss park` 暫停的期間，先不通知，`/boss unpark` 之後再通知。

**需要你決定的事（見文末「Open questions」）**：手動開著的窗格要不要允許 main 關掉後救回（建議：不要）；main 被直接關掉、沒有接班人時，要不要通知塔台（建議：不要）。

## Boss words (binding)

> 「未來能不能 sb 有能力 rescue 掉隊的 session（沒有 subagent done 的 subagent 也不是被 main 關閉的，可以通知他的 main 怎麼把他救回）？用他的正確 role 和 subagent 層級帶回來？」

His choice of the two designs: 「通知 main，由 main 決定救不救」. Straw Boss detects and offers; the main's model decides and makes the one call. Straw Boss never rescues by itself.

## Terms

- **Run**: one Maestro launch or resume, named by its run id (`PI_SUBAGENT_ID`). Its records sit in its **launcher's** artifacts folder (`netdata.ts` `artifacts(file)`): `subagent-activity/<run id>.json`, which the child's extension rewrites at every event, and `subagent-scripts/<name>-<run id>.sh` (a first launch) or `<name>-resume-<ms>.sh` (a resume, whose command carries the run id). Each script's header names the session file (`# Session:`), the pane (`# Surface:`) and the time (`# Generated:`).
- **Lineage** of a main: the main itself, plus each predecessor whose role record (`<stateDir>/roles/<key>.json`, `roles.ts`) carries `handedOver.to` equal to a session id already in the lineage (a `boss_handover` or a `boss_rotate`), followed back at most 8 steps.
- **End**: a `subagent_result` or `subagent_ping` custom message whose `details.id` is the run id, in the transcript of any session of the lineage, or a `subagent_cancel` call for that id. A result without `details.id` (written before Maestro `sb-host-a5a9c43`) counts for its `details.sessionFile` when it is newer than the run's script.
- **Straggler**: a run of the lineage with no end, not tracked by this process's Maestro, not in the park record, whose pi is gone (no pane runs its session file, the broker does not list the file's header id, neither the session file nor the activity file moved in the last 60 s), in two looks at least 60 s apart, and whose last activity is under 24 h old.

## Decisions

| # | Question | Decision |
|---|---|---|
| S1 | Which host | Only runs of sb's own host (`hostOwnsRuns()`). The retired pi-herdr-agents host keeps `orphan.ts`, `inherit.ts`, `restored.ts` and `childrevive.ts` as they are; the straggler look does not run there, and they do not run under sb's host, so no run is handled twice. |
| S2 | Who looks, and when | The launcher's own Straw Boss: a main, a member or a train that ran `subagent` (never a tower, never a subagent). It scans once at each `session_start` (any reason; a reload finds every live run still tracked) after the session's Herdr placement answered, and confirms on the existing 15 s timer only the runs that scan left open. No sb server sweep: only the launcher's process can read its Maestro registry and hand its model a message. |
| S3 | Who is told | The live session that heads the lineage: the main that launched the run, or its successor after `boss_handover` or `boss_rotate` once the predecessor's pi is gone. A live predecessor keeps its own runs. A main that died is told nothing until a tower revives it, and the revived main's start scan finds them. The boss sees one line in that main's pane, and the workspace tower one digest line (`digest.note`); neither starts a turn for the boss. |
| S4 | The rescue | One call the notice prepares: `subagent_resume` with `sessionPath`, the run's own `name`, its todo `item`, `autoExit: false` for an interactive run, and the fixed rescue `message`. No new tool and no new parameter. Maestro's resume already re-applies the role from the session's own sidecars (§3), and pi-todo-ledger binds the new run to the todo only on a real `subagent_resume` tool result. An `sb_rescue` tool that called Maestro's `execute` directly, as park calls `subagent_cancel`, would skip pi's `tool_call` and `tool_result` events: no ledger binding, no topic gate, no two-pis guard, no park bookkeeping. |
| S5 | Said once | A record per run, `straw-boss-stragglers.json` in the artifacts folder of the run's launcher, beside the launch records and the park record. It is written before the message goes. A session entry such as `{workerRevive}` would not do here: a successor after a rotation reads its predecessor's artifacts but not its session entries. |
| S6 | Finished while the main was away | The run left `<session>.exit`, and Maestro consumes it only in a live watcher. It is no straggler: its report goes to the main (encoded as `inherit.ts` `encoded`), and sb emits `subagent:run-end`, so the ledger counts its spend. |
| S7 | Still running untracked | A pane runs the run's own launch or resume script (`herdr pane process-info`, the proof `orphan.ts` uses), or the activity file moved in the last 60 s. Straw Boss watches it and delivers its `.exit` as in S6. When its pi goes without `.exit`, it becomes a straggler. |
| S8 | Panes revived outside a launcher | Detect both kinds and adopt only the proven one (§4). A **restored** pane, which Herdr started after a restart in the run's own pane on a new terminal, or the run's own Maestro child idle at its prompt, is adopted: the rescue call closes that pane and then resumes. A **foreign** pane is any other pi on the file (someone typed `pi --session`), and it is reported, never closed. It is offered once its pi is gone. |
| S9 | Limits | Not offered: last activity older than 24 h; a session file whose last two rescues each stopped without a report within 10 minutes (`looping`, for 1 h); a persistent specialist or a non-public session (policy sidecar). At most one notice per look, listing at most 12 runs; the rest go to the next look. Offers are held while the launcher's park record holds entries not yet asked to resume. |
| S10 | Lost while the main lived | `host/lost.ts` keeps its paragraph, which now carries the same prepared call (name, item, autoExit, rescue message) and the loop rule. A plain `sessionPath` plus "a message saying what is left" lost the name, and with it the todo's owner. |

## 1. Detection

### What is read

| Source | Read at | Gives |
|---|---|---|
| `artifacts(f)/subagent-activity/*.json` of each lineage file `f` | the start scan | run ids; `updatedAt` (else mtime) as the last activity; files older than 24 h are dropped by their mtime before anything else is read |
| `netdata.ts` `launchScripts(artifacts(f))` | the start scan | run id → session file, surface pane, agent, name, generated time; first launches and resumes alike (cached per folder) |
| the script text of a kept run | the start scan | `PI_SUBAGENT_AUTO_EXIT`, `PI_SUBAGENT_PERSISTENT` |
| `<session>.pi-herdr-subagent-policy.json` | the start scan | `persistent`, `owner`, `agent` |
| the session's own entries; each predecessor's session file, streamed once, only lines containing `subagent_result`, `subagent_ping` or `subagent_cancel` | the start scan | ends |
| Maestro's registry (`host/park.ts` `hostChildren`) | every look | tracked run ids and session files |
| `straw-boss-park.json` | every look | parked session files, and whether any entry is not yet asked |
| `straw-boss-stragglers.json` of each lineage folder | every look | runs already handled; rescues; terminal notes |
| the todos of the current branch (`todo.ts` `todosOfBranch`) | when a notice is written | the `item` whose `metadata.herdr.runs` holds the run id or session file (park's `itemOf`) |
| `<session>.exit` | every look | a report not yet delivered |
| `herdr pane list` | every look with an open run | panes running the file, their terminal and status |
| broker sessions (`host.sessions`) | every look with an open run | the header id listed |
| `herdr pane process-info` | only for a pane that runs the file | the run's own script in the foreground, or exactly one plain `pi` |
| the tail of the session file (`cut.ts`) | when a notice is written | the cut turn; the newest assistant message time |

A main with 500 old runs reads 500 directory entries and their mtimes, and opens the scripts of the runs from the last 24 h only. The cost test bounds it as `scriptReads` is bounded in `tests/kinds-net.test.ts`.

### The table

`classifyRun` in `src/straggler.ts`, in the style of `childdead.ts`: callers gather facts, and the module reads no file. The first row that holds wins; the last row, `looping`, then replaces a `straggler`, `restored` or `idle-own` verdict.

| State | Evidence | The launcher |
|---|---|---|
| `tracked` | Maestro's registry holds the run id, or a run on the same session file | nothing |
| `ended` | an end of the run in the lineage's transcripts | nothing |
| `parked` | the park record names the session file | nothing; `/boss unpark` owns it |
| `handled` | the straggler record has the run as `offered`, `delivered`, `rescued`, `skipped` or `stale` | nothing |
| `refused` | persistent, or the policy's owner is not `public`, or the session never started (no `"type":"message"` line, as `childrevive.ts` `started`) | records `skipped`, says nothing |
| `stale` | last activity (the later of the activity file and the session file) older than 24 h | records `stale`, says nothing |
| `superseded` | a later run of the lineage on the same session file exists, or the session file holds an assistant message newer than the run's last activity by more than 60 s (someone continued it elsewhere) | records `skipped`; the notice lists it in one line, with no call |
| `reported` | `<session>.exit` has a `type` | delivers its report (S6), records `delivered` |
| `running` | a pane runs the file, its foreground runs the run's own script, and Herdr says it works or the run is not interactive; or the activity file moved in the last 60 s | watches; the notice lists it once as running, with no call |
| `restored` | a pane runs the file with exactly one plain `pi` in its foreground; it is the script's `# Surface:` pane; its `terminal_id` differs from the one noted while the run was tracked; Herdr says `idle` or `done` | offered with adoption (S8) |
| `idle-own` | a pane runs the run's own script, Herdr says `idle` or `done`, and the run is interactive (`autoExit` 0) | offered with adoption |
| `foreign` | any other pane runs the file, or the broker lists its header id | the notice lists it once with the pane and no call; watched |
| `confirming` | none of the above, but seen gone in fewer than 2 looks 60 s apart, or the session or activity file moved in the last 60 s | waits |
| `straggler` | none of the above | offered |
| `looping` | a `straggler`, `restored` or `idle-own` whose session file had two rescues in the last hour, each of which stopped without a report within 10 minutes | offered with no call: launch a new run |

`restored`, `idle-own` and `straggler` are the three that carry a call. A watched `running` or `foreign` run that is later seen gone in two looks without `.exit` becomes `straggler`, and is offered then, once.

### Terminal notes

The restore proof needs the terminal the run had while it was live, the rule `restored.ts` used: a pane id kept, its terminal new. On each 15 s look that finds a tracked run whose pane is known and not yet noted, the launcher writes `{pane, terminal}` for that run into its record. That costs one `herdr pane list` per look while Maestro tracks a run that is not yet noted; a noted run costs nothing. A run that a restart caught before its first note has no proof, so it is `foreign`, and `foreign` is never closed.

### Lineage and ownership

At its start a session resolves its lineage from the role records. A predecessor whose pi is live (a pane runs its file, or the broker lists it) keeps its runs. The successor records it as pending and checks it on each 15 s look, and scans it once its pi has been gone for two looks. A rotation runs in the same process (`ctx.newSession`), so the predecessor's tracked runs are in the same Maestro registry and count as `tracked`. A fork (`forkmain.ts`) is not lineage: it inherits no runs.

Each record lives in the folder of the run's launcher, so a third main in the chain reads what the second one offered and rescued. Only the head of the lineage writes: a handed-over main is never revived (role records' `handedOver`, RVR-F004), so two live heads cannot share a predecessor.

## 2. The notice

One steering message per look that has something new to say (`customType: "straw-boss-straggler"`, `triggerTurn: true`, `deliverAs: "steer"`). Each run appears in exactly one notice for each state it is told in. The record is written first (`offered`, `delivered`, `watching`, with `to` set to the session id and `at`). A send that throws is shown as a warning in the pane and not tried again, the way `childrevive.ts` handles a failed send.

Text (model-facing, English, run texts framed by `encoded`):

```text
Straw Boss: some subagent runs of yours stopped without reporting, and nothing watches them now (your pi restarted, their pane closed, or a Herdr restart brought them back without their tooling). For each one, decide: rescue it with the one call given, or leave it (launch a new run, or drop the work and update its todo). A rescued run comes back as your subagent with its own role, model, thinking, tools, folder and todo. Its monitors, loops and any background process it started did not survive with it; the rescue message tells it to re-create what it still needs and to check the state before re-running anything.

- api-worker (role worker, todo t_ABCDEFGHIJ, run 0accb6d1, last active 2026-12-01T06:02:11Z): its pi is gone and it left no report; its last turn was cut at a bash call.
  subagent_resume {"sessionPath":"…/…_0accb6d1….jsonl","name":"api-worker","item":"t_ABCDEFGHIJ","message":"<rescue message>"}
- ui-review (role reviewer, run 5f0c2a9e): Herdr restarted it in pane w1:p4 without its subagent tooling, idle. The call closes that pane first.
  subagent_resume {…}

Finished while you were away (their reports follow; nothing to resume):
- scout-a (run …): <<< the text of subagent scout-a … >>>

Still running in their panes, watched by Straw Boss; their reports come here: test-runner (pane w1:p7).
Run by someone else in pane w2:p3, not offered while that pi runs: doc-fix. Its result reaches nobody; ask the boss whether to quit that pi.
Continued elsewhere after it stopped, not offered: old-scout (its session went on at …).
```

For a `looping` run the line says it stopped twice within 10 minutes of a rescue and gives no call: launch a new run with the task, or report the todo blocked.

The **rescue message** (the `message` argument, a constant in `straggler.ts`; the cut clause comes from `cut.ts` `describe`):

> Straw Boss: your run stopped before it reported (<why>), and your launcher resumed you as its subagent with your own role, model and folder. Your monitors, loops and watches did not survive, and a background process you started may still be running: check before you start another, and re-create what you still need. <Your last turn was cut: …> Check the current state before re-running anything that changes state, then finish the task you were given and report your result.

The pane line for the boss: `Straw Boss: 2 subagent runs of this main stopped without reporting; it was asked whether to rescue them`. The tower digest gets the same line with the main's name.

## 3. The rescue: what Maestro's resume re-applies

Read from `@nubl/maestro` 0.1.2 (`dist/maestro/adapters/pi/launch-resume.js`, `launch.js` `buildPiCommand`, `pi-extension/subagents/launch-tools.js` `registerResumeTool`), against a launch script of this run's own parent:

| Part of the role | A launch sets it with | Does resume re-apply it? | From where |
|---|---|---|---|
| agent role | `PI_SUBAGENT_AGENT` | yes | policy sidecar v2 `agent` |
| tools, denied tools | `--tools`, `PI_DENY_TOOLS` | yes | policy `tools`, `deniedTools` |
| self-spawn | `PI_SUBAGENT_SELF_SPAWN` | yes | policy `selfSpawn` |
| system prompt | `--append-system-prompt` / `--system-prompt` file | yes | the session's system-prompt sidecar |
| model | `--model` | yes | pi restores the session's last `model_change`; a scoped caller pins it with `--model` after checking the scope |
| thinking | `--thinking` | yes | the session's last `thinking_level_change` |
| skills | `PI_SUBAGENT_SKILLS`, injected once at the first turn | yes, through the transcript | the injected `pi-herdr-agents:declared-skills` message is in the session; resume sets the variable empty on purpose, so they are not injected twice |
| folder, worktree | `cd <cwd>` | yes | the session header's `cwd`; a worktree checkout is that folder |
| subagent level | `PI_SUBAGENT_DEPTH` | yes, as a child of the session that calls resume | a main at depth 0 gives depth 1, as the first launch did |
| name | `PI_SUBAGENT_NAME` | only when passed (default `Resume`) | the prepared call passes it |
| auto-exit | `PI_SUBAGENT_AUTO_EXIT` | only when passed (default true) | the prepared call passes `false` for an interactive run |
| todo | the ledger's launch binding | the ledger appends the new run id when `sessionPath` matches one task's `metadata.herdr.runs[].session`; `item` adds the checks to the message | the prepared call passes `item`; after a handover or rotation the successor's imported todos keep `metadata.herdr` (`handovertodo.ts` passes unknown fields through) |
| model scope | `PI_SUBAGENT_MODEL_SCOPE` | the caller's own scope | Maestro refuses a stored model outside it with "launch a new subagent" |
| solution space | `PI_SUBAGENT_SOLUTION_SPACE` | no | it only picks the thinking level at the first start, and the recorded level stands |
| agent folder | `PI_CODING_AGENT_DIR`, the launch folder's `.pi/agent` when the call gave `cwd` and that folder exists | no: the caller's own | a gap only for a project-local agent folder; a follow-up in the Maestro fork, not part of this spec |

So no role argument is needed: the role travels with the session file. The prepared call has to supply only the name, auto-exit and item, which the notice does.

**Why not the childrevive path.** `childrevive.ts` runs the run's own launch script again, outside the engine. Under sb's host that leaves the run untracked: no row under the todo, no steer, no cancel, no park, no done nudge, no ledger binding, no `subagent:run-end`. Straw Boss would also have to watch `.exit` in Maestro's place. The script also carries the old run id, which the ledger already counted. What this spec does reuse from it: `classify`'s two looks (`childdead.ts`), the started check, `cut.ts`, and `inherit.ts` `encoded` and `lastText`.

### The call, step by step (sb's `tool_call` and `tool_result` for `subagent_resume`, `src/host/rescue.ts`)

1. **Today's guard, widened.** Today a pane running the session file blocks the resume (`session.ts`, two pis on one file). If that pane is the `restored` or `idle-own` pane recorded in an `offered` record of the lineage, the guard first checks the proof again: the same pane, a plain pi alone (or the run's own script for `idle-own`), and `idle` or `done`. It writes `adopting` into the record, closes that pane with `herdr pane close`, and waits up to 5 s until it is gone. Then the call goes on. A failed proof or a pane that stays open blocks the call with the reason. Any other pane blocks it as today, with the foreign wording.
2. **Loop guard.** A resume of a session file whose record says `looping` (two rescues, each of which stopped without a report within 10 minutes, the last less than 1 h ago) is blocked: "it stopped twice right after a rescue; launch a new run with its task instead". It is the only new refusal, and a new `subagent` launch is never affected.
3. **Result.** On a `tool_result` with `details.id` and no error, the record of every lineage run on that session file that is `offered` or `adopting` becomes `rescued`, with the new run id and the time. The rescuing launcher's own record also gets the new run in `rescues` for that file, which the loop rule reads. A failed or refused resume leaves the record `offered`, and the boss sees one warning line.
4. Everything else is Maestro's resume as it is: a new split pane, a new run id, the result as a `subagent_result`.

A resume the model makes for any other reason (a follow-up to a finished run) passes through steps 1 to 4 unchanged, because no `offered` record names its file.

## 4. Panes revived outside a launcher (recommendation)

| Kind | Proof | Offered? | The call |
|---|---|---|---|
| Restored by Herdr | the run's own `# Surface:` pane, a new `terminal_id` against the note, one plain `pi`, idle or done | yes | closes the pane, then resumes |
| The run's own child, idle, untracked (interactive) | the run's own script in the pane's foreground, idle or done | yes | closes the pane, then resumes |
| The run's own child, working, untracked | the run's own script in the foreground, working, or activity moved | no: watched, its `.exit` delivered | none |
| Foreign (someone typed `pi --session`; an unnoted restore) | anything else | no: listed with its pane; offered once that pi is gone | blocked while it runs |

Recommended: adopt only with proof. Proof is what `restored.ts` required before it closed a pane, and the AGENTS.md design note applies here: screen reading cannot tell a draft the boss is typing in that pane. A foreign pi may be the boss's own conversation with the child. Closing it on the main's word alone would take a user-owned decision away from him, so it is an open question below and not the default.

Out of scope, with a follow-up recommended: a plain pi started by hand on a subagent session (no `PI_SUBAGENT_ID`, the policy sidecar beside its file) runs sb as a top-level session and may join the net as a member. Barring it, and telling its pane how it gets back under its main, is a change of its own.

## 5. Limits and interactions

- **Age.** Last activity older than 24 h: recorded `stale`, not offered, not said.
- **Rate.** One notice per look, at most 12 runs in it; the rest go to the next look. The start scan runs once per `session_start`. Confirm looks run only while a run is open, watched or pending, and stop when none is left.
- **Crash loop.** `looping` (S9). A rescue whose pane cannot be closed or whose resume fails is not retried by Straw Boss; the main may call again.
- **Park.** Parked runs are excluded (the park record). While the launcher's park record holds entries not yet asked to resume, new offers are held: they stay `confirming`, and one pane line says how many wait for `/boss unpark`. The first look after the unpark offers them. A rescued run is a tracked run, so a later `/boss park` parks it like any other.
- **Worker cap.** Not applied, as for any `subagent_resume` today (`cap.admit` weighs `subagent` only) and for unpark.
- **Topic gate.** A rescue is a resume, judged under the main's topic now (`surface.ts`); a refusal carries its own reason.
- **Lost while the main lived** (`host/lost.ts`). Maestro delivered the failure, so it is an end: the straggler look skips it. The lost paragraph gives the prepared call and follows the loop rule. A rescue from it is recorded in the same `rescues` list.
- **What a rescue does not bring back.** Monitors, loops, `boss_watch` watches, the in-flight tool call (the cut, told in the message), the old pane and its scrollback, a draft typed there, and the old run id. Background processes are not killed and may still be running; the message says to check.
- **Nested subagents.** A subagent's own children are not covered: a subagent runs no Straw Boss session.
- **Steering.** A `running` run that Straw Boss watches is not Maestro's, so `subagent_steer` cannot reach it.
- **A leftover pane.** The pane of a run whose pi died but whose shell lived stays open. Straw Boss does not close a pane it cannot prove is an idle plain pi.
- **No main.** A main that died has its runs offered after a tower revives it. A main that quit with no successor tells nobody (open question 2).

## 6. Files

Rule modules read no files and import nothing with IO, like `childdead.ts` and `dead.ts`. Each file stays well under 1,100 lines. `netdata.ts` is at its 290-line cap (`tests/imports.test.ts`) and does not change. `session.ts` (425) gains about 10 lines of wiring.

| File | New/changed | Holds | Lines (est.) |
|---|---|---|---|
| `src/straggler.ts` | new, rule | `RunFacts`, `classifyRun`, `restoreProof`, the loop rule, `noticeText`, `RESCUE_MESSAGE`, `resumeCall` (the JSON of the call) | 230 |
| `src/stragglerrecord.ts` | new, IO | read and atomic write of `straw-boss-stragglers.json` (`{v:1, runs:{[id]:{file,name,state,at,to?,why?,rescuedBy?}}, notes:{[id]:{pane,terminal}}, rescues:{[file]:[{at,run}]}}`) | 90 |
| `src/stragglerscan.ts` | new, IO | lineage from role records, the runs of a folder within 24 h, the ends in the transcripts, the facts of one run | 260 |
| `src/stragglers.ts` | new | the look: start scan, confirm looks, terminal notes, `.exit` delivery and `subagent:run-end`, watching, the notice | 280 |
| `src/host/rescue.ts` | new | the `subagent_resume` `tool_call` side (adoption, loop guard) and `tool_result` side (records) | 150 |
| `src/host/lost.ts` | changed | the paragraph uses `resumeCall` and the loop rule | +20 |
| `src/session.ts` | changed | wiring: the look under `hostOwnsRuns()` on start and on the 15 s timer; the resume guard moves into `host/rescue.ts` | +10 / −5 |
| `docs/how-it-works.md` and its zh-TW twin | changed | a new subsection "Stragglers" under "The subagent host", and the "A worker lost" bullet | — |
| `site/src/content/docs/reference/commands.md` and `zh-tw` twin; `skills/pi-straw-boss-subagents` | changed | `subagent_resume` as the rescue call; the operating guide's "worker ended without a result" | — |

## 7. Tests (red first)

- `tests/straggler.test.ts` (pure): each row of §1's table from facts, including the first-match order (a parked run that is also gone is `parked`; a `.exit` beats `restored`); the 24 h edge; `superseded` by a newer assistant message (and not by a newer `model_change` alone); `restoreProof` true only with the same pane, a new terminal, one plain pi, and idle or done; `looping` after two quick stops and not after one or after a slow one; `noticeText` lists at most 12 runs, says each one once, names the lost things, and gives each call as valid JSON with `name`, `item` when bound, and `autoExit: false` only for an interactive run; the looping line has no call.
- `tests/stragglerscan.test.ts` (temp folders): a first launch and a resume of the same file map to their ids; an end by `details.id`, by a legacy `sessionFile`, and by `subagent_cancel`; lineage through two `handedOver` steps, a live predecessor pending, the 8-step bound; 500 activity files older than 24 h open no script (`scriptReads` unchanged); the predecessor's transcript is read once per start.
- `tests/stragglers.test.ts` (the world of `tests/server-world.ts`, `tests/fake-clock.ts`): a main restarted with a gone run is told once after two looks 60 s apart; a `/reload` tells nothing new; a `.exit` is delivered encoded with `subagent:run-end` emitted once; a running run is watched and its `.exit` delivered; a foreign pane is listed, then offered once its pi is gone; offers are held while parked and come after unpark; after a rotation, the successor is told about the predecessor's runs and the record is written in the predecessor's folder; with `hostOwnsRuns()` false nothing runs; a send that throws is warned once and not repeated.
- `tests/rescue.test.ts`: a restored pane is closed and the resume goes through; a foreign pane still blocks; a failed close blocks; `looping` blocks a resume and not a `subagent`; a `tool_result` marks `rescued` and records the rescue; an unrelated resume is untouched.
- `tests/host-lost.test.ts` (changed): the paragraph carries the prepared call with the name.
- `tests/ledger-resume.test.ts` (contract): a handover snapshot keeps `metadata.herdr.runs[].session`, so a resume by `sessionPath` in the successor binds to the same todo uid.
- **Live**, in scratch workspaces of the default Herdr (AGENTS.md "Live checks"): a scratch main launches a worker with `item` and a task that sleeps 5 minutes. Quit the main's pi, `kill -9` the worker's pi (PID from `herdr pane process-info`), then start the main again with `pi --session <its file>`. Within about two minutes the main gets one notice with the call. It calls it, and the worker comes back in a new pane: its resume script carries `PI_SUBAGENT_AGENT=worker`, its session's model and thinking are unchanged, and the todo's `metadata.herdr.runs` gains the new id. A `/reload` afterwards says nothing new. The Herdr restore case is covered by unit tests only: a live Herdr restart would end every pane of the default Herdr.

## Open questions for the boss

1. **A pane someone started by hand.** Recommended: report it to the main and do not close it; offer the rescue once that pi is gone. The alternative lets the rescue close it when its pi has been idle for 10 minutes. That is faster, but it may close the boss's own conversation with the child, or a draft he is typing there, which sb cannot see.
2. **A main that quit for good with stragglers.** Recommended: nobody is told. The boss closed that main, and its stragglers went with its work. The alternative is one digest line to the workspace tower.

## Risks

- A Herdr restart within 15 s of a launch leaves no terminal note, so that run is `foreign` and waits for its plain pi to quit (the safe side).
- `superseded` by a newer assistant message can hide a run that the boss continued by hand and then left unfinished. The notice still lists it without a call, so the main can resume it on purpose.
- The predecessor's transcript is read whole once per start. A 100 MB main file costs about a second of IO at start, off the 15 s timer.

## Tasks

One branch, `feat/straggler-rescue` from `origin/main` a465f829, sequential (tasks 2 to 5 share `session.ts` and the record). One commit per task, Conventional Commits.

### 1. Rules
- **Files:** `src/straggler.ts`, `tests/straggler.test.ts`.
- **Behavior:** §1's table, the restore proof, the loop rule, the notice, the rescue message and call (§2).
- **Constraints:** no IO and no pi or typebox imports (`tests/pure-imports.test.ts`); reuse `childdead.ts` constants (`LIVE_MS`, `CONFIRM_MS`, `LOOKS` from `dead.ts`) and `inherit.ts` `encoded`.
- **Acceptance:** `npm run test:one -- tests/straggler.test.ts` red before, green after.
- **Depends on:** none.

### 2. Record and scan
- **Files:** `src/stragglerrecord.ts`, `src/stragglerscan.ts`, `tests/stragglerscan.test.ts`.
- **Behavior:** §1 "What is read" and "Lineage and ownership"; the record format of §6.
- **Constraints:** `netdata.ts` unchanged (it is at its cap); scripts are read only for runs active in the last 24 h; atomic tmp-and-rename writes, as `park.ts` does.
- **Acceptance:** `npm run test:one -- tests/stragglerscan.test.ts`.
- **Depends on:** task 1.

### 3. The look and the notice
- **Files:** `src/stragglers.ts`, `src/session.ts` (wiring), `tests/stragglers.test.ts`.
- **Behavior:** S2, S3, S5, S6, S7; terminal notes; park hold; the pane line and the digest line.
- **Constraints:** runs only when `hostOwnsRuns()`; never in a tower or a subagent; the record is written before each send; the tests follow AGENTS.md "Tests" (`sw.ctx()`, the fake clock, no wall-clock waits).
- **Acceptance:** `npm run test:one -- tests/stragglers.test.ts`.
- **Depends on:** task 2.

### 4. The rescue call and the lost paragraph
- **Files:** `src/host/rescue.ts`, `src/host/lost.ts`, `src/session.ts` (move the resume guard), `tests/rescue.test.ts`, `tests/host-lost.test.ts`, `tests/ledger-resume.test.ts`.
- **Behavior:** §3 steps 1 to 3; S10.
- **Constraints:** the only new refusal is `looping`; a resume of a file with no `offered` record behaves exactly as today.
- **Acceptance:** `npm run test:one -- tests/rescue.test.ts`, then the same for `tests/host-lost.test.ts` and `tests/ledger-resume.test.ts`.
- **Depends on:** task 3.

### 5. Docs
- **Files:** `docs/how-it-works.md`, `docs/how-it-works.zh-TW.md` (line for line, and move its commit line), `site/src/content/docs/reference/commands.md` and its `zh-tw` twin, `skills/pi-straw-boss-subagents/SKILL.md`, the status line of this spec.
- **Behavior:** a "Stragglers" subsection under "The subagent host" with stable anchors; "A worker lost" names the prepared call.
- **Acceptance:** `npm run test:one -- tests/twin.test.ts`, `cd site && npm ci && npm run build`.
- **Depends on:** task 4.

### 6. Join checkpoint (the coordinator)
- `npm run check` and `npm test` once on the branch head, then the live check of §7. Review by one fresh-context reviewer (the task touches the two-pis guard, a safety rule). Merge and release follow the coordinator's usual flow.

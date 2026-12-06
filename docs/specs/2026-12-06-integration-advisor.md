# Integration advisor and live config commands (2026-12-06)

Status: designed on `docs/integration-advisor` from `origin/main` 919eedc3 (0.144.0). Nothing here is implemented. The boss answered every [decision](#decisions) on 2026-12-06.

## Boss words (binding)

The quotes record intent; they are not an authority token. Agents trust each other, and disputes go to a tower (B.4).

> 「sb 是否會建議開 整合？應該有一些特徵能看出工作模式是否需要列車整合？」 (2026-12-06)

> 「可以，然後調整這個設定要有辦法讓 sb 自己做，看是不是有 config 相應的指令，從 init 到 config options」 (2026-12-06)

> 「設定以後就要起效，透過 server 去控制，不然 user 一直 reload 會很難工作」 (2026-12-06)

> 「不需要太強調我的原話，畢竟這也有可能偽造。我們基本上採 Agents 互信，有爭議時往上找 tower 仲裁，跨 tower 的問題找 Head tower 仲裁。」 (2026-12-06)

Standing rules: no process spawned in a hot path ([load gate](2026-12-05-load-gate.md#boss-words-binding)); the package is public, so no rule names a project; sb suggests and never turns a train on itself; a change to who merges or deploys is visible and disputable (B.4).

## Today

- sb never suggests integration. The only word on it is a refusal: `app X has no integration, so it takes no train` (`src/train/appsconfig.ts` `noTrainRefusal`, `readAppIntegration`).
- `apps.json` is `<root>/.straw-boss/apps.json`, else `<root>/.claude/straw-boss/apps.json` (`appsFile`); its fields are in `prompts/apps-config.md`. It is edited by hand; there is no config command (the server CLI has `doctor logs pane park procs prompt prune restart run serve status stop train unpark up ward worktrees`).
- Readers read the file at their event, mostly through `readApps`; `readMaxTrains` (`src/trainrole.ts`) and `checkoutProject` parse it on their own. Each reads the copy in its own checkout, so a train's worktree reads its branch's copy, not the main checkout's.

## Part A: the advisor

### A.1 Signals

Each signal is a file read the server already makes or can make cheaply. Nothing spawns `git` or any other process; reflogs and refs are read as files.

| # | Signal | Source (file or module) | Threshold (7-day window) | Why |
|---|---|---|---|---|
| S1 | Parallel mains in one repository | The capacity scan's `MainFacts` (`src/capacity.ts`, sampled by `src/server/capwatch.ts`) and each session's `cwd` from the server's look (`src/server/carcontext.ts` `Look`), folded to `repoRoot` (`appsconfig.ts`, cached per cwd); plus the count of folders under `~/.herdr/worktrees/<repo>/` (`src/server/worktreeprune.ts` `worktreeRoot`) | at least 3 live mains at once on 3 or more days, or at least 4 worktrees at the daily look | Two mains rarely collide on one base; from three, merge order and re-gating start to cost time |
| S2 | Many merges into one branch | The reflog files `<common git dir>/logs/refs/heads/<b>` and `logs/refs/remotes/origin/<b>` for the base guess (A.4), last 64 KB only | 5 or more updates a day on 3 or more days | Each update re-bases every open branch; a train turns N updates into one |
| S3 | Base red after a merge | Ledger rows `call_tower why=blocked` (`src/server/ledger.ts`, `<state>/ledger/<day>.jsonl`) from a session in the repo within 2 h after a base update; reflog entries on the base whose message starts `commit: Revert` within 24 h of an update | 2 or more in the window | Breakage found after a merge is what a train's joined gate catches first; it is weak alone, so it only adds weight |
| S4 | Expensive gates | `heavy-released` lines in `server.log` (and its three rotations) with `heldMs` for `test` and `build` (`src/heavyslots.ts`); this design adds the holder's `session` to that line so the server maps it to a repo | median hold 10 min or longer and at least 5 holds a day | A train runs one gate for N cars; per-branch gates of 10 min times N are what it saves |
| S5 | A shared integration base | `refs/heads/develop` (or `integration`, `staging`) as a loose ref file or a line of `packed-refs`, beside the default branch from `refs/remotes/origin/HEAD` | present, and S2 counts on it | Shapes the suggested `base`; never scores alone |
| S6 | Deploy targets | Presence of `.github/workflows/*deploy*`, a `.gitlab-ci.yml` that names a `deploy` stage (text match), `scripts/deploy*`, `deploy.sh` | any | Shapes the suggested `stages` (adds `deploy`) and `targets` (all `strict`); never scores |
| S7 | Several devices on one repository | The link's presence of a teammate device's mains (`src/presence.ts`, route tables in `src/operateroutes.ts`); a field for the repo's remote URL is added where missing | mains of 2 or more devices on the same remote URL on 3 or more days | Cars from several devices need one integrator to serialize them |

Score: S1 2, S2 2, S3 1, S4 1, S7 1. sb suggests when **S1 and S2 both hold and the score is 5 or more**. S1 and S2 are required because a train only pays off when there is a queue at one base. The thresholds are constants in one module (`src/advisor.ts`), each with its reason in a comment; they are not settings, since a public package should not ask users to tune a heuristic.

Never suggested: a repository whose `apps.json` already names an app with `integration` (`hasIntegrationApp`); a computer where the train is off (`src/trainswitch.ts` `integrationOff`); a repository dismissed (A.3).

### A.2 Where and when it runs

- **Sampling (S1, S7):** at the capacity watch's existing tick, the server adds the counts to `<state>/advisor/<key>.json` (`key` is the hash of the real `repoRoot`), as the day's highest count. This is a map update in memory and one atomic write a day per repository.
- **Evaluation:** once a day, at the first server tick after 04:00 local time, as `worktreeprunedaily.ts` schedules its pass (a date file `<state>/advisor/last-day.json`). It reads S2 to S6 for each repository sampled in the window, scores it, and writes the verdict with its evidence numbers to the repository's file. It reads bounded file tails only.
- `sb config advise [--repo <dir>]` runs the evaluation for one repository now and prints the evidence, whatever the rate limit.

### A.3 How it is told, rate limit, dismiss

- **Tower:** one heads-up through the server's notice path (`src/server/towerdirect.ts` `directLine`, kind `notice`) to the tower of the workspace whose mains scored. It names the repository, the evidence in numbers (`4 mains at once on 5 of 7 days; develop moved 9 times a day; 2 reverts`), the proposed config as a dry-run diff (B.3), and the two commands to accept or dismiss.
- **Board:** the project's row on the work board (`src/boardview.ts`) shows `integration suggested` until accepted, dismissed, or snoozed.
- **The main in the repository:** one notice on its next turn, as the stale reminder reaches a main (`src/server/capwatch.ts`), to the main with the latest move in that repository. It says what the tower got and how to accept or dismiss.
- **Rate limit:** once per repository per 7 days, and again only if the score rose.
- **Dismiss and snooze:** `sb config advise dismiss --repo <dir>` stops it for that repository until `sb config advise reset`; `sb config advise snooze 30d` (1 to 90 days). Kept in the repository's advisor file, per computer. Any main of the project may run them with a required `--reason`; each is logged (session, reason) and the workspace tower gets a heads-up (D4).

### A.4 Suggestion content

The proposal is what B.2's `init` and `set` would write: `base` from S5 (else the default branch), `stages: ["merge"]` (plus `deploy` when S6), every S6 target as `strict`, no `accept`, and the defaults for the sizes. It never proposes an `auto` target.

## Part B: config commands through the server

### B.1 Where settings live and how a change takes effect

**Decision (D1 = b):** commands write the tracked `<root>/.straw-boss/apps.json` of the repository's **main checkout**, through the server, atomically (write a temp file beside it, rename). There is no server layer and no `export`.

To keep "takes effect at once" in every worktree, the read funnel `readApps` in `appsconfig.ts` resolves the file from the repository's main checkout, not the reader's own checkout: a worktree's `.git` file names its gitdir, whose `commondir` file names the common git dir, and the main checkout is that dir's worktree (its parent); the funnel reads `<main checkout>/.straw-boss/apps.json`, else `.claude/straw-boss/apps.json`. All are file reads; no `git` is spawned. Every worktree of the repository thus reads one file. Every reader reads through the funnel per use; nothing parses the file on its own. The common-dir lookup is cached per cwd (it does not change); the file itself is never cached, except `carApp` below.

The change leaves the main checkout's file modified. Committing it is a normal commit by the main that made it (`sb config set` prints `commit <file> to share it`); until then other devices see the old value, and a branch that edits the same file merges as any other change.

#### Reader inventory and pickup

| Reader | Side | Reads | Today | After |
|---|---|---|---|---|
| `src/index.ts:147` `toolSet.carApp`, `src/traincar.ts:271` | extension (every session) | `hasIntegrationApp` | **cached at `session_start`**; a project turned on needs `/reload` to get `train_car` | the extension `stat`s the main checkout's file at each turn start and recomputes `carApp` when its mtime changed and, when `carApp` turns true, registers `train_car` then; turning off keeps the tool, and `noTrainRefusal` refuses its calls |
| `src/trainguard.ts:274, 432, 438, 496, 556` | extension (train, integrator) | `readAppIntegration(ctx.cwd)` | per call, from the worktree's own copy | per call through the funnel, from the main checkout's file; a departed train reads its snapshot (B.5) |
| `src/trainrole.ts:63` `readMaxTrains`, via `src/opener.ts:266` | extension | own parse | per open | folded into the funnel |
| `src/opener.ts:241, 243`, `src/callpeer.ts:63` | extension | `noTrainRefusal`, `checkoutProject` (own parse) | per call | `checkoutProject` folded into the funnel; both read the main checkout's file |
| `src/train/slipcheck.ts:17`, `src/train/needscheck.ts:20` | both | funnel | per call, own checkout's copy | per call, main checkout's file |
| `src/server/traincmds.ts:120-203` (`sb train check`) | CLI | funnel | per run, own checkout's copy | per run, main checkout's file |
| `src/server/carlanding.ts:83-311` | server | funnel, `appRepos`, `appLinkPaths` | per receipt | per receipt; a departed train's base from its snapshot |
| `src/server/workeropen.ts:106`, `src/server/workerally.ts:27` | server | `integrationBases` | per worker open | per worker open, main checkout's file |
| `src/server/carrehydrate.ts`, `src/server/towerdirect.ts` | server | the integrator's checkout | at restart, per slip | unchanged |

The only cache that needs a reload today is `toolSet.carApp`. The trainguard's `manifest` memo is parsed once per train, which is the snapshot B.5 makes explicit.

### B.2 Command surface

Both a CLI and a tool, one server request (`{cmd: "config", action, ...}` over the existing socket, `src/server/socket.ts`). The CLI is for the boss and for scripts; the tool `sb_config` is how a main or the tower applies a setting, with typed arguments and the refusals below. Neither edits a file itself; the server validates and writes.

```text
sb config init [--dir <repo>]               # scaffold <root>/.straw-boss/apps.json when none exists; prints it, writes on --yes
sb config show [--repo <dir>] [--json]      # the settings, each value tagged file | default
sb config set <path> <value> [--app <name>] [--reason "<why>"] [--yes]
sb config unset <path> [--app <name>] [--reason "<why>"] [--yes]
sb config validate [--repo <dir>]           # every refusal of the config, same texts as train check
sb config advise [--repo <dir>] | advise dismiss|snooze <days>|reset --repo <dir> --reason "<why>"
```

Examples: `sb config set integration.maxWaitMin 30` (top level), `sb config set integration.base develop --app api --reason "api merges batch on develop"`, `sb config set integration.targets.test-env strict --app api --reason "…"`.

`init` guesses the apps: the repository itself as one app, or one per entry of `package.json` `workspaces`, `pnpm-workspace.yaml`, `go.work`, or `.gitmodules`; `match` starts as the app's name. It writes no `integration` and no `forbidDirectCommit`. It refuses when a file exists: `sb: <file> exists; use sb config set`.

Without `--yes` (CLI) or `apply: true` (tool) every write is a dry run that prints the diff: `integration.maxCars (app api): 4 → 6`. With it the server writes the main checkout's file and answers the same diff and the new revision (the file's mtime).

### B.3 Validation

One `validateApps(config)` in `appsconfig.ts` gathers today's checks: `checkStages` and `parseAppAccept` (`src/train/accept.ts`), `sizing` (`src/train/risk.ts`), `maxTrainsOf` (`src/trainrole.ts`), `isName` for `project` and `skill` (`src/train/spec.ts`), and the target parser of `src/train/needs.ts`. `set` validates the whole file after the change and refuses it whole: `sb: integration.minCars must be a whole number from 1 to 32, not 0; nothing was written`. An unknown path refuses with the list of paths. `train check`, the train open, and `sb config validate` call the same function, so they cannot disagree.

### B.4 Authority split (D2) and mutual trust

| Kind | Paths | Rule |
|---|---|---|
| Authority | an app's `integration` object itself (on or off), `base`, `stages`, `accept`, `targets.*`, `skill` (top level and per app), `project`, `forbidDirectCommit` | any main of the project may write them with a required `reason`; logged; the workspace tower gets a heads-up |
| Tuning | `minCars`, `maxCars`, `maxWaitMin`, `budget`, `maxHeavy`, `maxTrains` | any main may write them; no reason required; logged |

Agents trust each other: there is no boss-words gate and no attempt to tell the boss from an agent (no env-var detection, no bash-guard block). An authority write without a reason refuses: `sb: integration.base decides where api's merges land; give --reason (tool: reason) and call again.` The heads-up to the tower (`directLine`, kind `notice`) names the repository, the session, the path, old and new, and the reason.

A main that disputes a change escalates to its tower, which arbitrates; a dispute between towers goes to the head tower. sb provides the record (the log below) and the escalation routes it already has; it does not decide disputes.

The `auto` target rule of `prompts/apps-config.md` is unchanged; this design does not touch it.

Every write is logged to `<state>/apps/<key>.log.jsonl` (`key` is the hash of the real `repoRoot`): time, session, path, old, new, and the reason when given. The ledger gets an id-only row (`config_set`), as the ledger keeps no text.

### B.5 A train already departed

**Recommendation (D3):** a departed train keeps the settings it departed with. At the train's open the server writes `<state>/trainboard/<project>/<code>/config.json`: the app's `integration` and its revision. The train's guard (`trainguard.ts` `manifestCheck`, `budgetOf`, `trainRefusals`) and the server's receipt (`carlanding.ts`, base) read that snapshot for that train. The integrator's yard, which decides the next departure, reads the funnel, so `minCars`, `maxCars`, `maxWaitMin`, `budget`, and `maxTrains` apply to the next departure at once. A train opened before this ships has no snapshot and reads the funnel, as today. `sb config set` names the trains it does not change: `trains 1206a, 1206b keep the settings they departed with`.

## Tests

- `tests/appsconfig-main.test.ts`: a linked worktree whose branch has its own `apps.json` reads the main checkout's file; the common-dir lookup works from a nested folder of a worktree; no module parses the file outside the funnel (an import check).
- `tests/config-cmd.test.ts`: dry run writes nothing; `--yes` writes the main checkout's file atomically (no partial file seen by a reader in a loop); tuning paths written without a reason and logged; each authority path refused without a reason with the exact text; accepted with one, logged with session and old/new, and a tower notice sent; dismiss and snooze refused without a reason; `init` refuses an existing file; `validate` and `train check` give the same refusals for one bad file.
- `tests/config-live.test.ts` (change applies without reload): in one server world (`sw.server()`, `sw.ctx()`), set `maxCars` through the server, then the integrator's yard sizing in the same live session reads the new value; turn an app's `integration` on, then the next turn of a live session in another worktree registers `train_car` with no `session_start`; `sb train check` reads the new `accept` at once; a departed train keeps its snapshot while a train opened after the change reads the new value.
- `tests/advisor.test.ts`: a table of fixture reflogs, ledger days, and `server.log` lines against the score; the 7-day limit and the higher-score exception on `tests/fake-clock.ts`; dismiss and snooze; an integrated repository and the switch off are never suggested; the spawn seam throws, so any process start fails the test.
- `tests/imports.test.ts` size budgets stay green; the new modules (`src/advisor.ts`, `src/server/configcmd.ts`, `src/configtool.ts`) stay small.

## Docs

`prompts/apps-config.md` (the commands, the main-checkout file, the reason rule and tower arbitration); `site/src/content/docs/reference/commands.md` and the `zh-tw` twin (`sb config` and `sb_config`); a guide page "Does this project need a merge train?" in both languages; `docs/how-it-works.md` a section on the advisor and live config, mirrored line for line in `docs/how-it-works.zh-TW.md`; `src/server/cliusage.ts`; release notes in `docs/releases/<v>.md`.

## Rollout

1. **Funnel:** fold `readMaxTrains` and `checkoutProject` into `readApps`; resolve the main checkout's file; add `validateApps`. A worktree whose branch edits `apps.json` stops reading its own copy; the release notes say so.
2. **Live pickup:** `carApp` checked at each turn; the departure snapshot (D3).
3. **Commands:** the server request, the CLI, the tool, the reason rule (D2), the change log and tower notice.
4. **Advisor:** sampling, the daily evaluation, the heads-ups, dismiss and snooze; the `session` field on `heavy-released`; the remote field for S7.
5. **Docs** with each slice; one release per slice.

Each slice gets one fresh-context review; slices 2 and 3 touch the guard and who may write, so their review covers the refusal paths.

## Risks

- S3 is noisy; it only adds weight and never suggests alone.
- An uncommitted change lives in one device's main checkout: other devices read the old value until it is committed and pulled. `sb config set` says so.
- The main checkout may hold other uncommitted edits; the config change is one more modified file, committed by name.
- Any main may change authority keys. The reason, the log, and the tower's heads-up make each change visible; disputes go to the tower, then the head tower.

## Decisions

Answered by the boss on 2026-12-06: D1 = b, D2 = a, D3 = a, D4 = a, D5 = a, D6 = a. His comment:

> 「不需要太強調我的原話，畢竟這也有可能偽造。我們基本上採 Agents 互信，有爭議時往上找 tower 仲裁，跨 tower 的問題找 Head tower 仲裁。」

| # | Decision | Answer |
|---|---|---|
| D1 | Where a command's write goes | (b) the tracked file in the main checkout, written through the server atomically; readers in every worktree read that file (B.1). No layer, no `export` |
| D2 | Which keys are authority keys | (a) the B.4 split; per his comment, authority keys need a reason, not his words |
| D3 | A departed train after a change | (a) keeps its departure settings; new departures use the new ones (B.5) |
| D4 | Who may dismiss or snooze the advisor | (a) as amended by his comment: any main with a reason, logged, the tower told (A.3) |
| D5 | How the CLI tells the boss from an agent | (a) as amended by his comment: no boss detection at all; agents are trusted, disputes go to the tower |
| D6 | Advisor thresholds | (a) A.1 as written; revisit after a month of `advise` evidence |

# Integration advisor and live config commands (2026-12-06)

Status: designed on `docs/integration-advisor` from `origin/main` 919eedc3 (0.144.0). Nothing here is implemented. The [open decisions](#open-decisions) need the boss before the slices that name them.

## Boss words (binding)

> 「sb 是否會建議開 整合？應該有一些特徵能看出工作模式是否需要列車整合？」 (2026-12-06)

> 「可以，然後調整這個設定要有辦法讓 sb 自己做，看是不是有 config 相應的指令，從 init 到 config options」 (2026-12-06)

> 「設定以後就要起效，透過 server 去控制，不然 user 一直 reload 會很難工作」 (2026-12-06)

Standing rules: no process spawned in a hot path ([load gate](2026-12-05-load-gate.md#boss-words-binding)); the package is public, so no rule names a project; sb suggests and never turns a train on itself; who may merge or deploy is the boss's decision.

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
- **The main in the repository:** one notice on its next turn, as the stale reminder reaches a main (`src/server/capwatch.ts`), to the main with the latest move in that repository. It says what the tower got and that the boss decides.
- **Rate limit:** once per repository per 7 days, and again only if the score rose.
- **Dismiss and snooze:** `sb config advise dismiss --repo <dir>` stops it for that repository until `sb config advise reset`; `sb config advise snooze 30d` (1 to 90 days). Kept in the repository's advisor file, per computer. A main may run them only with the boss's words (`--boss-words`), since a dismissal is his call.

### A.4 Suggestion content

The proposal is what B.2's `init` and `set` would write: `base` from S5 (else the default branch), `stages: ["merge"]` (plus `deploy` when S6), every S6 target as `strict`, no `accept`, and the defaults for the sizes. It never proposes an `auto` target.

## Part B: config commands through the server

### B.1 Where settings live and how a change takes effect

**Recommendation (D1):** the server keeps a **per-repository layer** `<state>/apps/<key>.json` (same key as A.2), written only by the server, atomically (write a temp file, rename). The one read funnel, `readApps` in `appsconfig.ts`, merges the layer over the repository's file: top-level `integration` fields replace by key, and each app's `integration` by app name and key; `null` unsets. Every reader that calls the funnel sees the new value on its next read, in every worktree of the repository (they share `repoRoot`), with no reload and no cache. The repository file stays the shareable baseline; `sb config export` writes the merged result into it for a commit when the boss wants it on other devices.

Writing the tracked file in the main checkout instead would leave that checkout dirty, would not reach the copies in worktrees, and would conflict with branches that touch the file.

#### Reader inventory and pickup

| Reader | Side | Reads | Today | After |
|---|---|---|---|---|
| `src/index.ts:147` `toolSet.carApp`, `src/traincar.ts:271` | extension (every session) | `hasIntegrationApp` | **cached at `session_start`**; a project turned on needs `/reload` to get `train_car` | the extension compares the layer's and the file's mtimes at each turn start (two `stat` calls) and, when `carApp` turns true, registers `train_car` then; turning off keeps the tool, and `noTrainRefusal` refuses its calls |
| `src/trainguard.ts:274, 432, 438, 496, 556` | extension (train, integrator) | `readAppIntegration(ctx.cwd)` | per call, from the worktree's own copy | per call through the funnel; a departed train reads its snapshot (B.5) |
| `src/trainrole.ts:63` `readMaxTrains`, via `src/opener.ts:266` | extension | own parse | per open | folded into the funnel |
| `src/opener.ts:241, 243`, `src/callpeer.ts:63` | extension | `noTrainRefusal`, `checkoutProject` (own parse) | per call | `checkoutProject` folded into the funnel |
| `src/train/slipcheck.ts:17`, `src/train/needscheck.ts:20` | both | funnel | per call | unchanged |
| `src/server/traincmds.ts:120-203` (`sb train check`) | CLI | funnel | per run | unchanged |
| `src/server/carlanding.ts:83-311` | server | funnel, `appRepos`, `appLinkPaths` | per receipt | per receipt; a departed train's base from its snapshot |
| `src/server/workeropen.ts:106`, `src/server/workerally.ts:27` | server | `integrationBases` | per worker open | unchanged |
| `src/server/carrehydrate.ts`, `src/server/towerdirect.ts` | server | the integrator's checkout | at restart, per slip | unchanged |

The only cache that needs a reload today is `toolSet.carApp`. The trainguard's `manifest` memo is parsed once per train, which is the snapshot B.5 makes explicit.

### B.2 Command surface

Both a CLI and a tool, one server request (`{cmd: "config", action, ...}` over the existing socket, `src/server/socket.ts`). The CLI is for the boss and for scripts; the tool `sb_config` is how a main or the tower applies a setting, with typed arguments and the refusals below. Neither edits a file itself; the server validates and writes.

```text
sb config init [--dir <repo>]               # scaffold <root>/.straw-boss/apps.json when none exists; prints it, writes on --yes
sb config show [--repo <dir>] [--json]      # the merged settings, each value tagged file | layer | default
sb config set <path> <value> [--app <name>] [--boss-words "<his words>"] [--yes]
sb config unset <path> [--app <name>] [--boss-words "<his words>"] [--yes]
sb config validate [--repo <dir>]           # every refusal of the merged config, same texts as train check
sb config export [--repo <dir>] [--yes]     # write the merged config into the repository file for a commit
sb config advise [--repo <dir>] | advise dismiss|snooze <days>|reset --repo <dir>
```

Examples: `sb config set integration.maxWaitMin 30` (top level), `sb config set integration.base develop --app api --boss-words "「api 走 develop 列車」"`, `sb config set integration.targets.test-env strict --app api --boss-words "…"`.

`init` guesses the apps: the repository itself as one app, or one per entry of `package.json` `workspaces`, `pnpm-workspace.yaml`, `go.work`, or `.gitmodules`; `match` starts as the app's name. It writes no `integration` and no `forbidDirectCommit`. It refuses when a file exists: `sb: <file> exists; use sb config set`.

Without `--yes` (CLI) or `apply: true` (tool) every write is a dry run that prints the diff: `integration.maxCars (app api): 4 → 6 (layer)`. With it the server writes and answers the same diff and the new revision (the layer's mtime).

### B.3 Validation

One `validateApps(config)` in `appsconfig.ts` gathers today's checks: `checkStages` and `parseAppAccept` (`src/train/accept.ts`), `sizing` (`src/train/risk.ts`), `maxTrainsOf` (`src/trainrole.ts`), `isName` for `project` and `skill` (`src/train/spec.ts`), and the target parser of `src/train/needs.ts`. `set` validates the merged result after the change and refuses it whole: `sb: integration.minCars must be a whole number from 1 to 32, not 0; nothing was written`. An unknown path refuses with the list of paths. `train check`, the train open, and `sb config validate` call the same function, so they cannot disagree.

### B.4 Authority split (D2)

| Kind | Paths | Rule |
|---|---|---|
| Authority | an app's `integration` object itself (on or off), `base`, `stages`, `accept`, `targets.*`, `skill` (top level and per app), `project`, `forbidDirectCommit` | refused without the boss's words, unless the boss runs the CLI |
| Tuning | `minCars`, `maxCars`, `maxWaitMin`, `budget`, `maxHeavy`, `maxTrains` | a main may set them; the server logs the change |

The tool refuses an authority write without `bossWords`: `sb: integration.base decides where api's merges land, which the boss decides. Show him the diff above, ask him (ask_user_question), and call again with bossWords set to his words verbatim.` The CLI refuses the same write when it runs in a pi session's shell (`PI_INTERCOM_SESSION_ID` or `PI_SUBAGENT_ID` set) without `--boss-words`; a plain terminal is the boss. An `auto` target additionally needs the words to name that target (today's rule in `prompts/apps-config.md`). Every write is logged to `<state>/apps/<key>.log.jsonl`: time, path, old, new, session, and the words for an authority write. The ledger gets an id-only row (`config_set`), as the ledger keeps no text.

### B.5 A train already departed

**Recommendation (D3):** a departed train keeps the settings it departed with. At the train's open the server writes `<state>/trainboard/<project>/<code>/config.json`: the app's merged `integration` and its revision. The train's guard (`trainguard.ts` `manifestCheck`, `budgetOf`, `trainRefusals`) and the server's receipt (`carlanding.ts`, base) read that snapshot for that train. The integrator's yard, which decides the next departure, reads the funnel, so `minCars`, `maxCars`, `maxWaitMin`, `budget`, and `maxTrains` apply to the next departure at once. A train opened before this ships has no snapshot and reads the funnel, as today. `sb config set` names the trains it does not change: `trains 1206a, 1206b keep the settings they departed with`.

## Tests

- `tests/appsconfig-layer.test.ts`: merge by key and app; `null` unsets; a layer that fails validation is a refusal naming the layer file; a worktree and the main checkout read the same merged value.
- `tests/config-cmd.test.ts`: dry run writes nothing; `--yes` writes atomically (no partial file seen by a reader in a loop); tuning paths written by a main; each authority path refused without words with the exact text; accepted with words and logged; CLI in a pi shell env refused without `--boss-words`; `init` refuses an existing file; `validate` and `train check` give the same refusals for one bad file.
- `tests/config-live.test.ts` (change applies without reload): in one server world (`sw.server()`, `sw.ctx()`), set `maxCars` through the server, then the integrator's yard sizing in the same live session reads the new value; turn an app's `integration` on, then the next turn of a live session registers `train_car` with no `session_start`; `sb train check` reads the new `accept` at once; a departed train keeps its snapshot while a train opened after the change reads the new value.
- `tests/advisor.test.ts`: a table of fixture reflogs, ledger days, and `server.log` lines against the score; the 7-day limit and the higher-score exception on `tests/fake-clock.ts`; dismiss and snooze; an integrated repository and the switch off are never suggested; the spawn seam throws, so any process start fails the test.
- `tests/imports.test.ts` size budgets stay green; the new modules (`src/advisor.ts`, `src/server/configcmd.ts`, `src/configtool.ts`) stay small.

## Docs

`prompts/apps-config.md` (the commands, the layer, the authority rule); `site/src/content/docs/reference/commands.md` and the `zh-tw` twin (`sb config` and `sb_config`); a guide page "Does this project need a merge train?" in both languages; `docs/how-it-works.md` a section on the advisor and the layer, mirrored line for line in `docs/how-it-works.zh-TW.md`; `src/server/cliusage.ts`; release notes in `docs/releases/<v>.md`.

## Rollout

1. **Funnel and layer:** fold `readMaxTrains` and `checkoutProject` into `readApps`; add the layer merge and `validateApps`. No behaviour change without a layer file.
2. **Live pickup:** `carApp` checked at each turn; the departure snapshot (D3).
3. **Commands:** the server request, the CLI, the tool, the authority gate (D2), the change log.
4. **Advisor:** sampling, the daily evaluation, the heads-ups, dismiss and snooze; the `session` field on `heavy-released`; the remote field for S7.
5. **Docs** with each slice; one release per slice.

Each slice gets one fresh-context review; slices 2 and 3 touch the guard and who may write, so their review covers the refusal paths.

## Risks

- S3 is noisy; it only adds weight and never suggests alone.
- The layer is per computer: a box and the Mac can disagree until `export` is committed. `sb config show` tags each value's source, and `validate` warns when the layer differs from the file.
- A main could put invented words in `bossWords`. As with `topicOverride`, the words are logged, and the tower sees each authority write.

## Open decisions

| # | Decision | Options | Recommendation |
|---|---|---|---|
| D1 | Where a command's write goes | (a) a server-owned layer in the state folder, merged over the file, `export` to share; (b) the tracked file in the main checkout; (c) a server copy every reader asks over the socket | (a): takes effect at once in every worktree, no dirty checkout, no socket round trip in the guard |
| D2 | Which keys need the boss's words | (a) the B.4 split; (b) every key; (c) only `targets` and the `integration` object itself | (a): the tuning keys change timing, not who merges or deploys; `project` and `skill` stay authority because they change where slips go and which checks gate a merge |
| D3 | A departed train after a change | (a) keeps its departure settings, new departures use the new ones; (b) every change applies to running trains | (a): a train's cars were checked against one config; changing `accept` or `base` mid-way breaks that |
| D4 | Who may dismiss or snooze the advisor | (a) the boss's words needed; (b) any main | (a): whether to suggest a train again is his call |
| D5 | How the CLI tells the boss from an agent | (a) pi session env vars mean an agent; (b) also block `sb config set` in the bash guard (`src/runallow.ts`) without `--boss-words` | (a) now, (b) if a write is seen bypassing it |
| D6 | Advisor thresholds | the constants in A.1; or looser (S1 at 2 mains) | A.1 as written; revisit after a month of `advise` evidence |

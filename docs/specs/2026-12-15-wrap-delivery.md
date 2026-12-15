# A wrap states where the goal was delivered (2026-12-15)

Status: implemented. New `src/wrapdelivery.ts` (the shape, the line, tag and title, the car checks); `src/wrapup.ts` (schema, refusal, milestone); `src/pool/wrapflow.ts` (car checks, the boss gate, dialog, no-terminal reply); `src/moments.ts` and `prompts/main.md` (texts); in [docs/how-it-works.md](../how-it-works.md#wrapping-up-an-idle-main) (Wrapping up an idle main, Car notices). Extends [idle wrap-up](2026-11-25-idle-wrap-up.md) part 1 (`src/wrapup.ts`, `src/pool/wrapflow.ts`). It keeps 5f3e096b ("let coordinators wrap after a car is received") and makes that path explicit.

## Boss words (binding, 2026-12-15)

> "I have some sessions were being wrap up without confirming if the goal was deployed, give a PR to fix it"
>
> "think harder and plan totally"

## Evidence

These are wrap milestones from one device's logbook (`<state>/logbook.json`), 2026-12-15. All of them were `the boss agreeing`:

- NC-872: "PR #2100 … merge 314dac21 and PR #2104 …". The daily log for the same work says "owner host installs pending". The dialog showed the summary only, and the open deployment was buried in it.
- NC-895: "a7fee583 pushed to fix/NC-895-post-fix-report; retained its clean, unmerged worktree". This one was not merged, let alone deployed.
- NC-795: "local scope handed off … at reviewed 4d603da9". Whether the handoff target deploys is not stated.

The event ledger holds 43 `wrapped`, 3 `auto-wrapped` and 22 `refused` wrap events for 2026-12-10 to 2026-12-15. No record says whether a wrapped goal reached its target.

## Causes

| # | Cause | Where |
|---|---|---|
| WD-C1 | `boss_wrap` checks only what still runs or is open: todos, queued messages, monitors, loops, watches, subagents and unclaimed pool posts. Nothing in it asks whether the goal reached its target. | `wrapflow.ts` `notReady` |
| WD-C2 | The idle nudge says "complete or delete every todo … then call boss_wrap". A deploy todo that waits on someone is deleted to get through WU-D6, and the open deployment disappears with it. | `moments.ts` `NUDGE_TEXT`, `HELD_NUDGE` |
| WD-C3 | The boss dialog is `Wrap up <name>?` plus the free-text summary. A pending deployment, if the main mentions it at all, is one clause in up to 800 characters. | `wrapflow.ts` confirm |
| WD-C4 | Auto mode and unattended devices approve any wrap without unclaimed pool posts. A goal that waits on the boss's deploy closes the only session that could verify it, and the tower only records the milestone. | `wrapflow.ts` approval |

## Decisions

| # | Question | Decision |
|---|---|---|
| WD-D1 | What does a main state? | A required `delivery` argument on every `boss_wrap` call, preview included: `state` is `deployed`, `not-needed` or `pending`, with `evidence` (1 to 300 characters). `pending` also requires `owner` (who takes the next step: `boss`, a session, `train`, a person; 1 to 80 characters) and `tracked` (where it is tracked: ticket key, PR, car ticket or head, pool item; 1 to 120 characters). A schema field, not a summary convention: a model skips a convention (WD-C2 is one), but it cannot skip a required argument. |
| WD-D2 | What does `evidence` hold? | `deployed`: the target, the version or SHA, and the check that saw it run there. `not-needed`: why the goal ships nothing (research, a read-only answer, docs that publish with the next release). `pending`: the step that remains. sb cannot verify a deployment it does not run, so the evidence is shown to the boss and recorded instead. |
| WD-D3 | What can sb check itself? | The cars this session coordinates (`<state>/trainboard/<project>/cars/`, `coordinator` = this session id, read with `listCars`). (a) A car that was received and has not ended means `deployed` and `not-needed` are refused: the refusal names the car and the `pending` form to use. (b) `pending` whose `tracked` names such a car, by first ticket or by a head prefix of at least 12 hex digits, is **car-tracked**: sb's car notices follow it through (a landed milestone, or a returned or dropped car escalated to the tower). (c) `tracked` that names a car of this session that has already landed, returned or dropped is refused, with the next step for that state. A car folder that cannot be read never makes a wrap car-tracked: the wrap falls back to WD-D4's boss gate. |
| WD-D4 | Who approves `pending`? | Car-tracked: as today (auto mode and unattended devices approve). Any other `pending` is never auto-approved and is gated like unclaimed pool posts: the dialog is asked in the pane under `asBoss` even in auto mode, or, with no terminal, sent once to the tower as `For the boss: …` (`blocked`), with the nudge clock held. A goal that waits on the boss's deploy is exactly what the boss must see, and the session stays open, so it can verify the deploy when he answers. |
| WD-D5 | What about the attended boss? | He is asked as today, but the dialog title carries the state: `Wrap up <name>? (deployed)`, `(no deploy needed)` or `(NOT DEPLOYED: <owner>)`. The first line of the body is `Delivery: …` with evidence, owner and tracked. This covers WD-C3; the three logbook cases were all attended. |
| WD-D6 | Backlog wraps (`backlog: <token>`)? | The boss asked to pause, so his request is the confirmation: `pending` with a backlog token follows the backlog rules, with no extra gate. `delivery` is still required and shown. |
| WD-D7 | What travels? | The tower milestone and the opener's copy start with the delivery line: `<name> (session …) wrapped up, <approver>: [delivery pending: owner boss; tracked NC-872; nixos-config host installs] <summary>`. The ledger row is unchanged (pi-evals reads it; the `why` values stay). |
| WD-D8 | The texts that lead to a wrap? | `NUDGE_TEXT` and `HELD_NUDGE` say "done" means the goal reached its target: if it ships (merge, release, install, deploy), verify that it runs there or watch what deploys it, and a step someone else owns is `pending`, not deleted. "Complete or delete every todo" is narrowed to "complete finished todos; delete only dropped work or a task reported to its owner, and put a step someone else owns in `delivery`". `NOTICE_NEXT.received` and `main.md`'s handoff line add `delivery pending (owner: train, tracked: the car)`. `WRAP_DESCRIPTION` names `delivery`. The `landed` notice is unchanged: it already asks for deployment evidence. |
| WD-D9 | Which roles? | Unchanged (WU-D8): the role checks run before `delivery` is read, so a tower, train, worker or chatter is refused for its role first. |

## Behavior

1. `boss_wrap({ summary, delivery, backlog? })`. The refusals keep their order (WU-D8, then summary), then `delivery` shape (WD-D1), then the car checks (WD-D3), then the existing open-work checks. Every problem is named in one refusal, as today: the summary's and the delivery's shape problems together, and the car checks' with the open work's. pi checks the schema before the tool runs, so a call with no `delivery` or a field of the wrong type is refused by pi first; WD-D9's order holds for every call that passes the schema, which carries the types only (the lengths and pending's `owner` and `tracked` are sb's).
2. Approval, after the existing checks pass:

| delivery | auto off, attended | auto mode | unattended device | no terminal |
|---|---|---|---|---|
| `deployed`, `not-needed` | dialog (title with state) | approved | approved | as today |
| `pending`, car-tracked | dialog | approved | approved | as today |
| `pending` with backlog token | backlog rules | backlog rules | backlog rules | backlog rules |
| `pending`, other | dialog, title `NOT DEPLOYED` | dialog under `asBoss` | dialog under `asBoss` | tower `blocked` once, session stays open |

"As today" in the no-terminal column means the existing rule: approved under auto mode or on an unattended device, otherwise refused because there is no terminal.

3. A yes re-runs every check, as RV-F001 requires, including the car checks: a car that landed while the boss read the dialog makes `pending` on it stale, and the wrap says so. An approval that is not the boss's own (auto mode, including auto mode that starts during an ordinary dialog, or an unattended device) holds for `pending` only while a car still follows it at that re-check; and every check reads the cars after its own waits, and once more after the wrap's last wait, right before the approval is chosen (review of a30cb879 and 30e20479, RV-F001).
4. The no-terminal reply for a gated wrap says what the boss is asked (pool posts, a pending delivery, or both) and what to do with his answer.
5. Matching `tracked` (WD-D3): a first ticket matches as a whole word, case-insensitive; a head matches by any run of 12 to 40 hex digits in `tracked` that starts it. When `tracked` names an in-flight car of this session, the wrap is car-tracked even if it also names an ended one (a returned car's rework rides as a new car under the same ticket); it is refused under (c) only when every car it names has ended. It is car-tracked only when every in-flight car it names was read from a project folder sb read whole, and nothing of the trainboard was left unread (the trainboard folder a link, more than 64 projects, a listing that failed).

## Changes

- `src/wrapup.ts`: schema (`delivery` object, required), `refusal` validates the shape, `finish` puts the delivery line into the milestone and the opener's copy.
- `src/pool/wrapflow.ts`: car checks in `notReady`, the boss gate for non-car-tracked `pending` beside `pool` (one `needsBoss` decision), title and body, generalized no-terminal reply. `s.saved.poolWrapAsked` keeps its key and now marks any gated wrap question.
- New `src/wrapdelivery.ts`: the pure parts (validate the shape, format the line and title, match `tracked` to a car, find this session's in-flight cars with `listCars` over the projects found under `<state>/trainboard/`, bounded and fail-closed).
- `src/moments.ts`, `prompts/main.md`: texts per WD-D8.
- Docs: `docs/how-it-works.md` and `docs/how-it-works.zh-TW.md` (wrapping up an idle main, car notices), a pointer from the 2026-11-25 spec to this one, and the site guides if they show a `boss_wrap` call.
- Tests: `tests/wrapup.test.ts` and `tests/wrap-backlog.test.ts` (each new rule fails before the change and passes after it), call sites that pass only `summary`, `tests/tools-budget.test.ts` (new measured size, with a comment line as the file does), and the text tests (`just-in-time`, `prompts`, `duty-prompts`) where they pin wording.

## Rejected

- **Prompt text only.** Similar guidance already existed (the `landed` notice asks for deployment evidence), and WD-C2 shows a model drops a step to satisfy a gate. A wording change alone leaves WD-C3 and WD-C4 as they are.
- **Refuse every `pending` wrap.** That reverses 5f3e096b: coordinators would sit open on every received car, and on every deploy the boss owns. The gate in WD-D4 keeps the session open only where nobody else follows through.
- **sb probes the deploy target.** sb names no environment (deploy targets belong to the project skill). Projects without a train have no `version` source to read.
- **A `delivery` ledger field.** It is useful for measurement, but the row schema is pi-evals' contract. That is a follow-up, not this fix.

## Limits

- `tracked` that is not a car is free text: a ticket key is shown, not checked against a tracker.
- A rotated main's cars carry the predecessor's session id as `coordinator`, so they are not seen as this session's. Its `pending` is then gated by the boss (fail-closed), not refused.
- `deployed` evidence is the main's word. The boss sees it in the dialog; under auto mode it is recorded in the milestone.
- A folder sb cannot read limits only car-tracking: the (a) and (c) refusals use the cars it did read, and an unreadable folder never refuses `deployed` or `not-needed` (the main could not fix it). The gated dialog then says which folder or file was not read.
- `poolWrapAsked` marks one wrap question per session: a second gated wrap after the tower took one (for posts or a delivery) asks nothing new and gets the same reply.

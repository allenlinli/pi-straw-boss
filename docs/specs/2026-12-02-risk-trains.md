# Risk-sized merge trains, with a worker's risk declaration

Status: approved by the boss, 2026-12-02. Implemented across sb (this repo), the integrating skill, ttt (team-toon-tack) and pi-team-work.

## Boss words (binding)

> 「我認為應該以更動規模和風險評估來決定，而非一次就是四張票」
> 「不可退化，4 張是最小值」
> On the evaluation page: 「24 點（建議）」 for FE2 and framework; 「照做（建議）」 for the rest.
> 「另外，這應該整合 ttt 或工作留選擇的回報方式，讓完成的工人自行申報風險程度，而不是組裝時核對，告訴 sb」
> 「teamwork 應該考慮完工申報，比起 diff ，這個風險評估會更重要，如果 review 後導致功能擴大，要補申報」

## The declaration

The worker who finished the car declares its risk. The integrator does not rate cars. The declaration travels through the report channel the project chose (a ttt handoff, or the worker's final report), and the coordinator copies it onto the car slip.

Slip line, on its own line right after `review:`:

    risk: <light|medium|heavy> @ <sha40> | scope: <what behaviour changes, for whom; ≤160 chars> | signals: <s1>; <s2>; …

- **Points come from the tier:** light 1, medium 2, heavy 4. The line carries no points.
- **`@ <sha40>` must equal the slip's `head`.** Any commit after a declaration, review fixes included, needs a new declaration at the new head, even when the tier stays the same. When a review widened the feature, the new `scope` says so (補申報).
- **Signals:** 1 to 6, each at most 80 characters, separated by `; `.
  - When the project skill names a rating command, the first signal is `rated <tier> by <command>`. The command reads the diff and is advice: the declaration wins.
  - A declared tier below the command's tier gives its reason in the next signal.
- **What the worker weighs:** the declaration is the worker's own judgment of functional risk, and it matters more than the diff size. Weigh what behaviour changes and for whom, which shared surfaces it touches (contracts, routes, stores, migrations, permissions, dependencies, build), and how far a break would reach.

`light` is a car that changes one module, behind no shared seam. `medium` crosses modules or touches a shared seam. `heavy` changes something every other car depends on: dependencies, build or CI, a regenerated client, a framework pin, a migration, a write-path guard, a permission seed. The project skill lists its concrete paths.

## Scheduling

- **Floor.** A train may always take min(`minCars`, ready) cars, in arrival order. `minCars` defaults to 4. Risk only adds cars.
- **Heavy cars.** A train takes at most `maxHeavy` heavy cars (default 1). A second heavy car is swapped for a later non-heavy car only when the train still has `minCars` cars; otherwise it rides.
- **Budget.** Beyond the floor, add cars in arrival order while the sum of points stays within `budget`. Without a `budget`, the `maxCars` count rule holds as before.
- **Retake.** A car dropped from an earlier train rides one tier up (capped at heavy) until it lands. The integrator applies this at receipt, since the worker cannot see train history. It goes in the train record, never on the slip.
- **Departure.** A train departs when its app's lane is free: no train of that app is assembling or gating. With `maxWaitMin` 0, a lone car departs at once. Each car's `departs` line, `Load` and the red-pipeline hold still apply.
- **Overlap.** The next train of an app may assemble and be reviewed while the previous one merges or deploys.
  - After the previous merge reaches the base, re-cut on the new base. A re-cut with no new conflict needs only a delta review.
  - Full gates run on the re-cut head.
  - Merge only after the previous train's Deploy verify.
  - `maxTrains` caps the project.
- **Review scaling.** Each car was reviewed alone before its slip, so the train review reads interactions only.
  - Up to about 2,000 changed lines (excluding tests and generated files): one reviewer.
  - Above that: one fresh reviewer per group of cars that share files or a module, at about 2,000 lines each, plus one seam reviewer (routes, stores, contracts, i18n keys, regenerated clients).
  - All reviewers read the same head.
- **Red gate.** Bisect at most ⌈log2 cars⌉ rounds.

## Settings (`apps.json` `integration`, top level or per app)

| Field | Meaning | Default |
|---|---|---|
| `minCars` | The floor | 4 |
| `budget` | Points per train beyond the floor. When it is set, every slip needs a `risk:` line | absent (count rule) |
| `maxHeavy` | Heavy cars per train | 1 |
| `maxWaitMin` | 0 departs when the lane is free | 60 |
| `maxCars` | Hard ceiling | 4 without `budget` |

moldplan-center sets FE2 and framework to 24, v3 and insight to 6, and `maxTrains` to 4.

## Where each part lives

- **sb:**
  - Parse and check the slip's `risk:` line in `train check`: present when the app has a `budget`, well formed, and `@` equal to `head`.
  - The `train` todo's `spec.cars[].risk` holds `{tier, declared, signals, bumped?}`, checked against `minCars`, `budget` and `maxHeavy`.
  - Add the new apps.json fields.
  - Yard view: show points used against the budget.
  - Prompts:
    - integrator: departure, size and retake;
    - planning or worker briefs: a worker on a car declares at its final head;
    - coordinator: copy the declaration and re-declare after review commits.
- **integrating skill:**
  - receive-car: the slip line and the owner's checks.
  - train: departure, size, overlap, review scaling and bisect.
  - seams: the new settings, plus a "risk rating" seam naming the project's rating command.
- **ttt:**
  - `ttt handoff --risk "<tier> @ <sha40> | scope: … | signals: …"` writes the declaration into the handoff comment.
  - `ttt declare <ticket> --risk "…"` posts a re-declaration (補申報) as its own comment.
  - `ttt pickup` and `ttt show` print the latest declaration.
  - A work order carries the latest declaration per ticket.
- **pi-team-work:**
  - `handoff` takes `risk`.
  - A new `declare` action re-declares, through the same confirm-then-post flow as `handoff`.
  - `pickup` shows the latest declaration.

## Change log

2026-12-02: A budgeted app defaults to a ceiling of 32. After applying per-app overrides, refuse `minCars > maxCars` and report both values. A count-only app ignores the floor and may keep a ceiling below four.

2026-12-02 (review): A per-app `budget: null` turns off an inherited budget. Only budgeted apps get sizing range checks and an sb-enforced `maxCars` ceiling. Without a budget, the project keeps its count-based scheduling policy; sb adds no `maxCars` or `maxWaitMin` refusal. The existing 32-row limit on the todo format is unchanged.

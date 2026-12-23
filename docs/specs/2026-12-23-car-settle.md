# A handed-over car leaves its sender's list, and a finished train leaves the board

Status: approved in direction by the boss, 2026-12-23. Not built. Needs pi-todo-ledger, sb, and one seam text in pi-anchorloop.

> 如果整合者要一直回查，那就有問題，應該要和 todo 一起整理好，todo 結束後，車開走，就要歸檔。todo 要的話可以擴充，而且送車以後，該todo也應該要轉或是設定成 done，現在都卡在 waiting，邏輯上正確，但是工序上有問題

## What happens today

Counted on 2026-12-23 over the sessions written in 24 hours: 510 open todos, 314 waiting. 24 wait on a car: 18 of those cars were received, 6 had landed and the todo still waited. 6 of the integrator's 7 train waits name a train with no board.

`received` tells the sender to complete the car todo "only if landing was its last step". It seldom is: the todo also names a version to check or a ticket to close. So it waits, the main cannot wrap, and after the landing a person or a model must remember to finish it.

## Rules

1. **One owner at a time.** Until `received` the car is the sender's. From `received` on it is the train's. Nobody holds a todo for work that is somebody else's turn.
2. **sb moves the todo, in code.** No model has to remember it.
3. **What comes after the landing travels with the car**, and comes back as new work when it is due, not as a wait.
4. **Settled means closed everywhere at once**: car, todos, train, board.

## The sender's todo

The slip may carry `then:`: what the sender still does after the landing (check the version, close a ticket), one line each. The slip form asks for it; none is a valid answer.

| Car state | What sb does with the sender's todo |
|---|---|
| sent | nothing; it stays in progress |
| `received` | completes it as **handed over**, the receipt as evidence, naming train and car |
| `returned`, `dropped` | reopens the same todo, `in_progress`, with the reason |
| `landed`, with `then:` | creates one new todo with those lines and the landed version and commit |
| `landed`, without | nothing; the notice is recorded and wakes nobody |

- The todo is the one named on the slip (`todo:`, filled by sb from the todo in progress), else the one whose `waitsOn` names the car. Several cars of one todo: it is handed over when the last one is received.
- When the sender has wrapped, its successor or the pool gets the `then:` todo or the reopened one, by the route a returned car takes today.
- Work that needs the landed change to begin (`blockedBy`, or `waitsOn: car:`) still waits. That is a real wait. It is a different todo from the one that sent the car. On `landed` sb clears that link itself instead of asking for it.

## Handing over ends the reporting

> 送車以後，甚至也不用不斷往前回報進度了。我的意思是說，交接以後，只要不是直屬的工作者，不需要報告後續進度 (the boss, 2026-12-23)

This holds for every handover: a car, a pool item, a `route`, a tower's dispatch, a topic or a seat handed on. Over two days 1,880 of 2,159 `call_peer` messages expected no reply.

- Whoever takes work over owns it to the end and reports to nobody: no progress, no "started", no "done".
- **A direct worker still reports**: a subagent to the session that launched it, as today, nested ones to their own launcher.
- Three things still go back to the giver: the work itself, returned or refused with a reason; a question only the giver can answer; a result the giver asked for in so many words, which makes it a request and not a handover (`result: wanted` on the item, off by default).
- What the next owner needs is a handover, not a report: the landing record to the releaser.
- Whoever wants to know looks: `board_read`, the GUI, `boss_watch` for one thing that matters. Nobody is asked for progress.

What this changes in sb:

| Today | Then |
|---|---|
| every car notice wakes the sender | `received` and a `landed` without `then:` change the todo and wake nobody; `returned`, `dropped` and a `then:` todo wake |
| a dispatched item says "send the result to" its requester, and its check defaults to "result sent" (`src/pool/dispatch.ts` `resultLine`, `checkOf`) | only with `result: wanted`; else the check is the work's own |
| `milestone` for a landed task (`main.md`) | dropped; a milestone answers a request that wants one |
| a main opened by a tower reports done so that the tower can close it | the wrap itself tells sb, which closes the pane |
| prompts of tower, lead, standing and integrator | one sentence: you gave it away, so do not ask or tell how it goes |

A returned car, a failed deploy and a decision for the boss are not progress and are never silenced by this.

## The ledger

pi-todo-ledger gains an outcome on `completed`: `handed-over`, with `to` (`car:<sha>`), shown as 已交車. A todo's own check stays as it is: `handed-over` says who holds the rest and claims no pass. Only sb's call with a receipt sets it, and only that call reopens it. An older ledger reads it as `completed`.

## The integrator and the train

- The departure todo is complete at the departure: the train session holds the train from there. sb completes it with the train's code. No `waitsOn: train:`.
- What a later step needs is written on the car when it happens: the retake tier and the train it came from, the landed version and commit, the carrier. The integrator reads the car it holds, never an old train.
- The landing message to the releaser is built by sb from that record; the integrator adds a hold or a remark when it has one.

## Archiving

A train is settled when it has ended, each of its cars has its end, each notice is delivered or given up, and each todo above has moved. Then it is archived at once (`2026-12-23-train-archive.md`). The hour is only the longest wait for the last of these; after it, what is missing is named to the integrator, and the train goes all the same.

## Moving over

At the first start sb handles today's waits once: a todo waiting on a landed car is asked to close with the landing as evidence, one waiting on a received car becomes handed over. It lists what it changed to each main in one message. A todo whose text promises more than the landing gets that rest as a `then:` todo.

## Done when

- After `received`, a sender whose car lands without `then:` gets no message. A dispatched item without `result: wanted` ends with none to its requester.
- From `received` on, no sending todo stays open or waiting, and a returned car reopens exactly one.
- A main whose last work was a car can wrap at `received`.
- The integrator's session reads no board of an ended train in a day of use.
- The count above, taken again after a week: car waits left are only of todos that need the change to begin.

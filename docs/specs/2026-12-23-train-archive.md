# A finished train leaves the live folder

Status: ordered by the boss, 2026-12-23. Built on `feat/train-archive`. The next step, which also moves the sender's todos, is `2026-12-23-car-settle.md` (on `feat/car-settle`).

> 列車記錄就算不清，一直讀取也並不合理，卸貨以後應該端時間那就該撤下

> 如果整合者要一直回查，那就有問題，應該要和 todo 一起整理好，todo 結束後，車開走，就要歸檔

## What happened before

One project held 802 train folders on 2026-12-23, 797 of them ended, in 16,100 files (11.9 MB of content, 63 MB on disk). About 27 trains are added a day and nothing left before day 30. Every reading of the page, every wait round of a train's step and every todo call of a train read them again.

## When a train goes

A train goes to the archive once it is **settled**: it ended (`land` completed, or `train end`), each of its cars has its end, and each notice of those cars is delivered or given up. The server looks once a minute, so that is at most a minute later. `trainSettled` (`src/server/trainsettled.ts`) is the one function that says so and names what is missing. The next step adds the todos there.

One hour after the end (`LONGEST_WAIT_MS`) the train goes all the same, and the log names what was missing (`train-archive-missing`).

Five guards keep an ended train longer. Each is named in the log once (`train-archive-held`):

| Guard | Why |
|---|---|
| `session` | The process that wrote its board still runs. It writes the board again at every todo call, its monitors read the frozen steps, and it can still void its `land`. |
| `stack` | An open train is stacked on it. That train's guard reads this one's end, head and removed cars at each publish and at its re-cut, and it may run an older sb that knows no archive. A board or `stack.json` of the project that cannot be read holds them too, since it may name any base. |
| `unreadable` | Its `end.json` or `stack.json` does not read, or its folder holds something that is not a small regular file. Nothing is moved that cannot be moved whole. |
| `back` | A late `train_car` brought it back in the last 10 minutes (below), or, past the hour, one of its cars was set in the last 10 minutes and its notice is still on its way. |
| `lock` | Another process holds the archive's lock: `train archive --off`, or a second server on the state folder. |

A train that has not ended, or whose board does not read, never goes.

## Where it goes

`<state>/trainarchive/<project>/`, beside `trainboard/` and in no listing of it:

- `<code>.json`, one file per train: `files` (each file of its folder by name, as text, so it comes back byte for byte), `cars` (its car and notice files), `departure`, `open` (its row in the tower's opener ledger, with what a landing is checked against), `ended`, `archived`, and `missing` when it left unsettled.
- `index.jsonl`, one line per train, the last line of a code counts: code, app, when and how it ended, its session, and each car's tickets, head, coordinator and end. Lookups by car or ticket read this file and no train.
- `.leaving/<code>/`, the live folder on its way out.

`<state>/trainarchive/lock~/archive.lock` is one lock for the whole archive, of the kind the train steps use (`trainlock.ts`). The lock of a process that is gone is taken over.

## The move

The server takes the archive's lock for the first train of a look that goes, reads that train again under it, and holds it until the look ends.

1. Write `<code>.json` under a temporary name, flush it, rename it.
2. Add its line to `index.jsonl`.
3. Compare the live files with what was read, and look at the switch. If anything changed or archiving is off, take 1 back and leave the train where it is.
4. Rename the live folder to `.leaving/<code>`. This is the moment it leaves, and it is one rename.
5. Compare `.leaving/<code>` with `<code>.json` once more, write `<code>.json` again if a write slipped in, then remove the departure file, the car files and the folder.

Until 4 the live train is whole, and every reader takes the live one first. After 4 the archive is whole. A stop after 4 leaves a `.leaving` folder, and the next look goes on at 5. A `.leaving` folder with no archive file goes back to the live folder.

A car file that a train still in the live folder carries stays there. The archive has its copy.

The first run takes the newest train first, one at a time with a pause between them. Reads are cut into slices of a few milliseconds and the flush runs off the main thread.

## Who reads what

"Ended" marks a reader that looks back at an ended train, and the fact it takes.

| Reader | Runs | Now | Ended: which fact |
|---|---|---|---|
| Page and car rows (`trainyard.ts`) | each reading | live folder, and the newest archived trains from memory | the ended trains the page lists, and the stages of the app's last landed train. Each archived train is read once per server start or when it is moved |
| Auto watch (`autowatch.ts`) | 15 min | the page's reading | cars landed since the last look |
| Wait round of a step (`traingate.ts`) | each poll | live | how the base of a stacked train ended: guard `stack` |
| A train's guard (`trainguard.ts` `others`, `recutGate`) | each todo call | live | the same, and the base's removed cars: guard `stack` |
| Restart and reload guard (`restartguard.ts`) | on demand, reload pass | live | none |
| The opener's quota (`door.ts`) | each open | live | none |
| Code used once (`unusedBoard`) | each open | live folder, else whether the archive file exists | that the code was used |
| Opener ledger rows (`towerstore.ts` `live`) | each ledger read | a row lives 24 h or while its train is live. 577 rows had stayed for ended trains. A row of a train that left is skipped once it is a day old, and the tower's next open rewrites its ledger without it | what the train went on, now `open` in the archive |
| `train:` waits (`waitresolve.ts`) | each pool round | live, else the index | that it landed or ended |
| Owner lookup by ticket (`owner/trains.ts`) | on demand | live, and the index | who carried the ticket and how it ended |
| Reminder of an overdue slip (`endedSlip`) | 15 min per slip | book, live car file, else the index | that the car landed or was dropped |
| Weight of a car sent again (`carretake.ts`) | each receipt | the car, and the yard | the tier it rode with. It was only in the yard row of the ended train. Now it is also written on the car when it is returned or dropped, so it outlives that row |
| Receipt for a train (`carjoin.ts`) | each receipt | live; an archived train is brought back first, as below | that it is past forming |
| Whether a head is on the base of a finished train (`carlanding.ts` `onBase`) | a stacked train asks | the record, else `open` in the archive by code | the base and remote its open read |
| Late `returned`, `dropped`, `landed` by the integrator (`carbook.ts`, `carlanding.ts`, `carproof.ts`) | a car set after its train left | the train is brought back first, for 10 minutes | end, steps, gates, open row: the whole landing proof, unchanged |
| A car taken back after a restart (`carrestartrule.ts`) | start, until decided | live, else the archive by code | whether the car landed with it or left it |
| Settings a train departed with (`departure.ts`) | the integrator edits an old `train` todo | live, else the archive by code | base, accept and sizes at its departure |
| Done milestone (`towertrain.ts` `trainEnded`), revive (`reviver.ts`) | per call | live, else the archive by code | that it ended |
| `train status`, `train end`, `train clear`, `train notices` | on demand | live; `--train CODE` and `--state ended` also read the archive by code | everything |
| The daily prune (`trainsweep.ts`) | 24 h | live, and the index | when it ended |
| Role records of trains (`stateprune.ts`) | 24 h | live | none: an archived train needs no restore |
| pi-evals `work/sb.ts` (another package) | its extraction | `trainboard/<project>/cars` only | landed cars per coordinator and when. It has to read `index.jsonl` as well, whose lines keep each car's coordinator, tickets, end and time |

A train's row keeps what the page showed before: the newest 64 trains, open ones first. The finished ones are cut together by code, whether they are still in the live folder or in the archive. So the page, the auto watch, which reads the page's rows, and `train status --state ended` miss no newer train while the first move is under way, which takes minutes.

## Late words about an archived train

When the integrator sets a car whose train is in the archive, the server first puts the train back into the live folder, with its open row, and then runs the same checks as before. No proof has a second path. The archive copy stays until the train is moved again, and the live one wins.

A session that comes back and writes its board makes a new live folder. It wins too, and the files it lacks are taken from the archive copy at the next move.

## How long it stays

30 days after the end, as before, now counted on the index. The rules that protect a train stay: an integrator index that names its path, a yard that lists it. Its ledger file in `trains/` goes with it as before.

A car file on no live board and in no yard goes 30 days after its last state, with its notice. A car that any server's book names stays, in memory or in its saved copy; if a saved copy cannot be read, no such car goes. 123 of these had been left behind, 113 of them `received` cars no book knew any more.

The integrator's own index (`trains/<project>/<app>.json`) may still name the head of such a car: it did for 63 of the 123. That does not keep the car file. The index keeps its own record, and no guard reads these files. They are read only for what is shown: the car rows and notices of the page, `train notices`, the list `train end` prints, and the reminder of an overdue slip.

## The way back to 0.186.0

`node dist/server/cli.mjs train archive --off` stops the archiving, also in a running server, and moves every archived train back whole. Then install 0.186.0, which reads them as if they had never left. `train archive --on` starts it again. `train archive` alone prints how many trains it holds and whether it is on.

The command turns the switch and then takes the archive's lock, so it and a move are never under way at once. A server that is moving a train finishes that one, and the command waits up to 30 seconds for it. If the lock is not free by then, the command puts nothing back, says which process holds it and exits 1, and it can run again. With the lock it restores every train, the one that left last first, so a car that two trains carried comes back in the life it lived last. It deletes a train's archive file only when it sees the train whole in the live folder right before: its files, its cars and their notices, and its departure settings.

A car file comes back with the time of its last state as its file time. `train end` and `train notices` read the newest 256 car files of a project, so hundreds of files dated today would push out the cars of an open train.

A second look at the switch after the rename would not have been enough. A server can be held up for longer than any wait while it removes the car files of a train, and those would be gone from a train the command had already put back.

An older sb beside the new one sees an archived train as one it has already deleted. Its lookups refuse or find nothing. Two rules are looser there until the session reloads:

- An older tower session would let a code be used again more than a day after its open. A code names its day, so that takes a deliberate reuse.
- An older integrator session checks an edit of a finished train's `train` todo against today's `apps.json`. The settings the train departed with have left the live folder with it, and `configOf` (`trainguard.ts`) falls back to the project's own. Reload the integrators after the install.

## Premises, checked before the build

- A train's folder holds only small JSON files: 802 folders, at most 48 files and 62 KB.
- `trainarchive/` is on the same file system as `trainboard/`, so a folder moves by one rename.
- Whoever writes a board makes its folder first (`writePrivate`), so a late writer makes a live folder again and never writes into the archive.
- The server's book in memory, not the car files, decides a car. After a restart it holds no ended car, so every car it weighs again was ended by the running version.
- No file under the state folder names a path of a train: 0 in the integrator's indexes, 0 in 3,800 car files, 0 in 802 boards.

## Figures

`node scripts/bench-trains.ts [--src <checkout>]` builds 800 ended trains and 10 open ones, 15 files and two cars each, and times one full round of each reader. Medians of 15 rounds on a GitHub runner (4 cores), 2026-12-24; file calls are the same in every run.

| Reader | Before | After |
|---|---|---|
| Wait round of a step, and each todo call of a train | 76 ms, 3,241 file calls | 0.9 ms, 41 |
| Page reading, with nothing changed | 14.7 ms, 723 | 5.5 ms, 130 |
| Restart guard | 4.5 ms, 194 | 0.7 ms, 32 |
| Opener's quota | 5.3 ms, 193 | 0.5 ms, 31 |
| Opener's ledger, once the tower's next open has dropped the old rows; as before until then | 4.6 ms, 784 | 0.1 ms, 1 |
| Owner lookup by ticket | 22 ms, 131 | 3.8 ms, 24 |
| `train status` | 7.0 ms, 269 | 1.3 ms, 54 |
| Daily prune (dry run) | 47 ms, 3,245 | 13 ms, 55 |
| `train:` wait on an ended train | 0.5 ms, 4 | 0.3 ms, 5 |
| Reminder of an overdue slip | 0.1 ms, 4 | 0.2 ms, 4 |
| New: the look for finished trains, each minute | none | 0.4 ms, 35 |

The overdue slip gains nothing. It reads one file either way.

The first move of 800 trains takes 6 to 13 seconds there, and 99 of 100 gaps in which the main thread could do nothing else are about 5 ms or shorter. A few are longer, because a synchronous file call sometimes waits for the disk:

- One early run had a gap of 212 ms. Nothing recorded what the thread did in it, so that one stays unexplained. A yield added afterwards did not cure it: a later run of the same code had gaps of 223 and 152 ms.
- The first suspect was a rewrite of the opener's ledger at the end of a look, which flushed the file. It ran once a look, so it could not explain two gaps in one run. It is gone since: the tower's next open rewrites the ledger anyway.
- Ten runs that recorded every slow file call had gaps of up to 361 ms. Nearly all of that time was the rename of an archive file that had just been flushed. That rename is awaited now.
- With another process flushing files on the same disk, eight runs each, the longest gap was 135 ms before that change and 72 ms after it, and gaps over 100 ms went from three to none. On a quiet disk the longest was 18 ms in ten runs.

What still waits for a slow disk is the rename of the live folder and the removal of the live copies. They stay synchronous on purpose: a late word that came in the middle of a removal could take back half a folder.

These figures do not ask for `node:sqlite`. What was slow was reading trains nobody asked about, and the one lookup over many trains, by car or ticket, reads one file of about 500 bytes a train.

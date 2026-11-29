# Tower event delivery: one ledger, idempotent sends, one trust gate

Status: design record of `fix/midrun-event-requeue`, not released.
The behaviour is in [how-it-works](../how-it-works.md#limits-2) once it ships.

## Why a design

On 2026-11-29 a tower run took a car slip that arrived while the run was live.
It ended idle without a note, and the quit deleted the slip.
Three review rounds of patches followed (MIDRUN-F001 to F009).
Each round closed its findings and opened new races, because the state of an event was spread over five places: the queue file, the parked folder, the run record, maps in the server's memory, and the link holder's inbox.
A restart lost the memory, a move between folders could lose the file, and each new check guarded one door of several.

The boss chose to fix it by design.
This record defines that design: where an event's state lives, how each state changes, what a crash at any point leaves, and why each finding cannot happen again.

## The three rules

1. **One durable row per event.**
   An event's delivery state is written in one file, by an atomic rename, before anything acts on the new state.
   A crash between two steps leaves the old row or the new one, never neither.
2. **Idempotent delivery.**
   A send that settles an event carries that event's delivery id.
   Every receiver drops a second message from the same sender with the same id.
   So handing an event to another run is safe whenever the old attempt's outcome is unknown: at worst the receiver sees the id twice and keeps the first.
3. **Explicit settling and one trust gate.**
   Only a tool call's reported `settles` settles an event, and a call that names an event settles exactly that one.
   Every path by which an ally message's content leaves the server goes through one gate, which drops the message after a trust downgrade.

## (a) The delivery ledger

### Local events

The ledger row of a local event (intercom, boss, notice, timer) is its queue file, `tower/<ws>/queue/<seq>-<id>.json`, written whole by `writeDurable` (a flushed temp file renamed over the old one).

| State | On disk | Entered by |
|---|---|---|
| queued | the row, no `taken`, no `parked` | `appendEvent`; a return; **Deliver again** |
| offered(run) | `taken: {run, at}` | `run-taken`, written before the run is told `ok` |
| in-flight(run) | `taken` names a run whose record has an `outcome` | the run ended with a tool call under way (`finish`), so its events stay with it |
| settled | the row is gone; the run record lists the id in `acted` or `covered` | a call's `settles` (written to the record first), or an accepted `tower_done` (its note row first, then the record) |
| returned | `taken` removed, `crashes + 1`, `flag` set: the row is queued again | the run's end, a restart's recovery |
| parked | `parked: true` in the same row | two returns, or a call still under way `callGrace` after the end |
| dropped | the row is gone | a stale event's run ending (`drop`), **Drop**, the 24-hour purge |

The poll's answer is no transition.
An event the poll handed out and the run has not confirmed is held for that run in the server's memory only; a restart forgets the hold, and the row is still queued.

Parking no longer moves the file.
Before, `parkEvent` wrote the copy in `queue/parked/` and removed the queued one, and `unparkEvent` removed the parked copy before it wrote the queued one, so a crash between the two lost the event (F002).
Now both are one rewrite of the same row.
`queue/parked/` is read for rows an earlier build parked; a transition of such a row writes the row in `queue/` first and removes the old file after, and a server that finds the same id in both keeps the one in `queue/`.

The attempt of the in-flight state is the tool call, which runs inside the server: it cannot outlive the server that runs it.
So nothing of the attempt has to survive a restart but the fact that the run ended holding the event, which the row and the run record already say, and the delivery id, which is the event's own id (see (b)).

### Ally messages

An ally message lives in the link holder's inbox, which is not the server's to write.
Its ledger row is `tower/<ws>/deliveries/<id>.json`, one file per message, written by `writeDurable`:

| State | Row | Entered by |
|---|---|---|
| queued | no row, or `state: "returned"` | the holder lists the message |
| offered(run, level, team) | `state: "offered"`, the run, the team and the level its sender stood at | `run-taken`, before the run is told `ok` |
| in-flight(run) | `state: "offered"`, its run ended with a call under way | `finish` |
| settled | `state: "settled"` | a call's `settles` or an accepted `tower_done`, written to the run record first; the row says so before the holder is told (`taken`) |
| returned | `state: "returned"`, `returns + 1`, the run cleared, the team and level kept | the run's end without a settle, a restart's recovery |
| dropped | `state: "settled"` with `dropped` | the trust gate, a sender that left the team, a second return |

A row a run settled is removed once the holder no longer lists the message and the row is ten minutes old; any other row (dropped, returned, offered) whose message is no longer listed goes after 7 days, the age of the device's thread, so the thread's gate still knows the message was dropped or handed over under a level (MIDRUN4-F001).
A look at the inbox that lists nothing for a moment therefore forgets neither a settle nor a level.
Until a settled row goes, no ally run is given the message, which is what the in-memory `handedBack` map, `allySettled` and `allyHeld` sets, and the run records' `stamps` did before; they are gone.
The returns count is on the row, so it survives a restart, which the in-memory `poison` map did not.

### Recovery

What a server that starts does with each row (`attach`), so that a crash at any point is defined:

- A local row offered to a run whose record has no outcome: the run is recovering, and reconnects within `lost` or ends as crashed.
- A local row offered to a run that ended, or to the last server's headless run: settled if the run's record lists it (`acted`, `covered`, or the note row's `covers`), and removed; otherwise returned with the flag `crash` (an attempt may have been under way, so it is "possibly handled").
- A row in both `queue/` and `queue/parked/`: the `queue/` row wins, and the other file is never read again; it goes with that row's next park, unpark or removal, or with the 24-hour purge.
- An ally row `settled`: the holder is told again (telling it twice is harmless), and the row goes once the inbox no longer lists the message.
- An ally row `offered` to a run that is not live: settled if the run's record lists it, else returned.

## (b) Idempotent delivery

### The delivery id

The header field `dlv=<16 hex>` carries it.
A send that would settle event `E` carries `dlv = sha256(E, what the send is)`, cut to 16 hex, where what the send is is its tool, its target (a workspace by its id, a session by its id, the head's ask), its text, and the flags of its header that change what the receiver does with it, as the header carries them: `reply` (a `tower_send`, a `tower_reply`, a `call_tower`, the head's forward), a `call_tower`'s `why`, and what a head's forward `supersedes` (`towerseen.ts` `deliveryId`, `runtools.ts` `sendOf`).
`SEND_ARGS` in runtools.ts names what every argument of these tools is to the id (text, target, event, flag, or apart: kept by the server or sent by another path), and `tests/delivery-paths.test.ts` reads the tools' parameter schemas against it: an argument it does not name, or a flag whose two values give one id, fails (MIDRUN5-F010).
The sends that carry one:

- a forward of a car slip (`tower_send` or `tower_reply` with `forward`, the integrator's door): `E` is the slip's event, the `fwd` it already names, and the text is the slip's own;
- a `tower_reply`, a `tower_send` to towers, a `call_tower`, or an answer to the head (`tower_send {head: true}`) that settles `E`;
- the head's forward to a workspace tower (`headtools.ts`), which settles the turn's event; its ask keeps the id, and the same forward again goes under that open ask instead of a new one (MIDRUN4-F002). A try whose outcome is unknown leaves its ask open: the server's outbox says `delivery_unknown` when pi-intercom cannot say whether the session got it or the client's send threw once it had the message, and a send to a tower one of whose tries was unknown stays unknown whatever a later try said. The ask is the delivery's record across its tries, this call's and any parallel one of the same forward (headasks.ts): each try is counted on it as it begins (`pending`, in the write that opens or reuses it) and ends with `endTry`, which marks it `delivered` or `unconfirmed`; a try that failed for certain closes the ask only when no try is pending, none delivered and none was unknown, so a failed try never closes an ask another try delivered or may still deliver, and the tower's copy and the head's open ask are always the same one (MIDRUN5-F002, MIDRUN6-F002b). A try a server that went never ended may have delivered: the next server's towers end it as unknown when they start, before any of its runs can forward (headasks.ts `endLeftTries`), so its ask is marked unconfirmed and no later try that fails for certain closes it (MIDRUN7). An ask whose tries all ended unknown stays open its 24 hours, marked *delivery unconfirmed* on the head's page and in its brief (`unconfirmedOf`) until a try delivers it, its tower takes it into a run, or an answer comes;
- an ally run's `tower_reply` to a session of this computer, with `E` the message's id.

An event's id never changes, so a retry of the same send by the next run, after a return, a park, **Deliver again**, or a restart, carries the same id without anything stored for it.
Any other send of the same event, a second answer of the same run among them, has its own id, so two sends of one turn with other text, or with the same text and another flag (one expecting a reply, one not), are two messages to the receiver (MIDRUN4-F010, MIDRUN5-F010).
A send that settles nothing carries no `dlv`.
The head's notice to a workspace nobody is in is no send and carries no `dlv`: it is written into that workspace's queue, one copy per notice and `supersedes` (`appendQuiet`, keyed by `quietKey`: a notice with none keeps the key of its text alone that servers before it gave, so their copy is replaced), and its ask carries the `dlv` made from that key, so the same notice parked again with the same `supersedes` replaces the copy and goes under the ask it was parked under, and the same text with another `supersedes` is another notice, with an ask and a copy of its own (MIDRUN6, MIDRUN7). A park writes the copy anew, so its 24 hours (the file's age, `purgeQueues`) start again, and so do its ask's (`parkAsk` moves `last`).
A `tower_send` that names two deliveries (`forward` with `device`, `head`, `waitsOn`, `standing`, `for` or `inReplyTo`; `head` with `device`, `waitsOn`, `standing` or `for`) is refused before anything is read or sent, so a named delivery is never sent as another or settled as the turn's (MIDRUN4-F003).

### The receivers

Every receiver of these sends runs sb.

- **Tower identities and the head tower** are the sb server's own intercom clients (`towers.ts` `wire`, `headside.ts` `headIntake`).
  Their dedupe ledger, `seen.jsonl` (`towerseen.ts`), keeps a row per `(sender, dlv, text)` beside the row per message id, the text being the hash of what follows the header.
  A message whose `(sender, dlv, text)` is there is "seen": it is not queued again and still gets its `queued` receipt, so the sender's confirm counts it as delivered.
  The same `(sender, dlv)` with other text is no second try (a sender's bug, or a build that gave every send of an event the event's id): it is queued as new, with a `tower-dlv-reused` log line.
  Rows are kept 48 hours and 5,000 per workspace, as the message rows are, and the queue seeds them at start.
- **Mains and every other pi session** load sb's extension: `src/index.ts` registers it in every pi of this computer but a subagent child, and the tower's mains and integrators are tabs' mains.
  pi-intercom injects each message as an `intercom_message` custom message, and offers no inbound hook.
  sb's `deliveryseen.ts` therefore reads the session's context before each model call (`context`): the first message with a given `(sender, dlv, text)` is kept, and a later one with another broker message id is replaced, for the model, by one line saying it is a duplicate delivery of a message above, with nothing to do; one with other text is kept as it came.
  The first carrier of each pair is recorded in the session (`appendEntry("sb-delivery")`) so a compaction that drops it from the context does not make the next copy new.
  Rows are kept 24 hours and 500 per session.

The sender's view does not change: pi-intercom still sends its receipt for the duplicate, so `confirmSend` counts the send as delivered, which it is.

The receiver records an id when the message reaches it, not when the message is acted on.
A duplicate that arrives while the first copy is still being worked on is still a duplicate.

### What follows

- **Deliver again is always open.**
  The refusal while an old call may still deliver (round 3) lived in memory and was lost with a restart (F002).
  It is gone: the old call's late delivery and the next run's forward of the same slip carry the same id, and the receiver keeps one.
  A parked row is no part of the queue's cap (`MAX_QUEUE` counts waiting rows only), so it stays for **Deliver again** until the 24-hour purge (MIDRUN4-F011).
  A row **Deliver again** puts back waits again, and the cap holds as for an append (MIDRUN5-F011), but drops only the oldest waiting rows nobody holds and the boss did not put back: never a row a run holds (`taken`), one put back (`again`, which unparkEvent writes), a parked row, or the row just written. With only those left the queue holds more than the cap until one goes (MIDRUN6-F011b).
- **A forward to several sessions sends to all of them again.**
  The confirmed-recipients file of round 1 (`forwards.json`) and `towerSend`'s `skip` are gone: a session that had the forward drops the second copy, and its receipt makes the forward complete.

## (c) The trust gate

`deliverable(svc, item)` is the one gate for an ally message's content.
It drops (hands back) a message whose ledger row says it was handed over under a team and level its sender no longer stands at, or whose holder cannot tell who is in the team; a message with no row has never been handed over and passes.
It runs where the content leaves the server.
The inbox and the thread reach the server sealed (allyledger.ts `sealInbox`, at the holder's read in allyport.ts): the port carries a brand with nothing on it to read or call, and only the delivery ledger opens it, in `items`, `listed` and `thread`, each behind the gate, which `itemsOf`, `threadOf` and `devicesWaiting` read through. The pick a caller gives `items` is handed each message's id and device alone (`Picked`), so only the gate's answer carries a body (MIDRUN6).
`tests/delivery-paths.test.ts` holds this by type (a read through the port, or an alias of it, does not compile), by object (the sealed inbox has its brand alone, and allyledger.ts exports no way to open one), and by source (the holder's inbox and thread are read only in allyport.ts):

- the run's brief (`issue`, `allyBrief`), the gap of round 3 (F001), and the device's thread in it (`threadOf`, the ledger's `visible`): a row of a message the gate dropped, or would drop now, is not shown (MIDRUN4-F001); both are read after the brief's last wait, so a sender who falls while the brief waits on Herdr is held to it in the claim's answer (MIDRUN5-F001);
- the poll's handout (`allyEvents`), and its offer again of a message the run did not confirm (MIDRUN4-F001);
- what a run's tools read of its messages: the integrator's door (`allyAnswers`), `ally_escalate` (`allyMessages`), `askedIn`, and the asks of `runOf`;
- redelivery: the look at the inbox that begins a run (`devicesWaiting`) and the run's own read of what it was admitted for.

A downgrade drops the message, as every quit dropped it before the acks.
The end of a run that is no crash, timeout or Herdr restart applies the same gate to what it returns.

## (d) Explicit settling

`ToolResult.settles` is the only way a call settles events, for local, head and ally runs alike.
The server never infers a settle from a turn ending, from an event's sender, or from a run's outcome.

Each tool computes its `settles` before it sends, from what the call names:

| The call names | It settles |
|---|---|
| `event` (`tower_reply`) | that event; a car slip is refused here |
| `slip` (`tower_reply`) | that slip |
| `forward` | the slip's event and its older copies, once every target confirmed |
| `waitsOn.event` | that waits-on call |
| `inReplyTo` on an ally run's `tower_send` | the run's messages that carry that ask |
| `inReplyTo` on `tower_send {head: true}` | the run's events from the head identity whose header carries that `ask=` (F003) |
| nothing of these | the event the run's extension says started the call's turn (`turn`), when the server confirms the run took it and it is no car slip or waits-on call; a `tower_reply` to a waits-on call's raiser settles that call |

A read, a list, a send that reached no one, or a call that failed settles nothing.
A call that names an event never falls back to the turn's.
The turn is the call's own stamp from the run's extension, checked against what the run took, not something the server guesses.

A settle reported after the run ended (its call was under way) counts while the event is still that run's: offered to it, in-flight with it, or parked by its grace.
Once another run took the event, the late settle is kept on the old run's record only, and the new run's own calls decide.

## (e) States and invariants

| # | Invariant | Holds by | Ablation |
|---|---|---|---|
| I1 | An event's row is never absent while the event is undelivered. | One file per event, written by rename; no transition removes before it writes. | `unparkEvent` removing first: the interrupted unpark test loses the event. |
| I2 | A settled event reaches no other run. | The settle is on the run record before the row is removed or the holder told; recovery reads the record. | `attach` ignoring `acted`: the restart test hands the acted event on. |
| I3 | An undelivered event is never lost by a run's end. | Every end returns what is not settled; only `settles`, `covered` or a drop remove a row. | A quit removing what it took: the lost-slip test. |
| I4 | A receiver keeps one copy per delivery id. | `dlv` on every settling send; `(sender, dlv)` rows in `towerseen.ts` and `deliveryseen.ts`. | `check` ignoring `dlv`: the restart-while-parked test queues the slip twice; the extension test shows both copies. |
| I5 | No ally message content reaches a run at a lower trust than it was handed over under. | The inbox sealed, opened only by the ledger's `items`, `listed` and `thread`, which `deliverable` and `visible` gate, read as late as the answer that carries them; a structure test holds it by type and source. | The gate removed from `itemsOf`: the brief test shows the message. |
| I6 | Only what a call names settles, and a named event is never replaced by the turn's. | `settles` computed per tool from its arguments; the server keeps nothing else. | `answerHead` settling the turn: the head `inReplyTo` test settles B. |
| I7 | An event a call may still settle goes to no other run while that call lives, and to the next run, flagged, once it cannot. | The in-flight state (the row offered to an ended run) and the grace; a restart ends every call. | The hold removed: the reply-under-way test hands the event on. |

### How each finding is closed

| Finding | What happened | Why it cannot now |
|---|---|---|
| R1 F001, R2 F001, R3 F001 | A message handed over at one level reached a run at a lower one: at the next run (R1), between a run's start and its poll (R2), in the claim's brief (R3). | I5: one gate on the one read of the content; no path reads `o.ally.waiting` for text. |
| R1 F002 | A call that answered after the run ended found no record to write to; a partial forward was retried in full. | I7 and I4: the run is held while its call lives; a retry to all targets is deduped. |
| R2 F002, R3 F002 | **Deliver again** sent a slip twice; a restart forgot the refusal; an unpark could lose the event. | I4 makes a second delivery harmless, so there is no refusal to forget; I1 makes the unpark one write. |
| R1 F003, R2 F003, R3 F003 | A list or an empty send settled its turn; a reply settled its sender's other events; an `inReplyTo` (ally, then head) settled the turn's event. | I6. |
| R1 F004 | Messages the last server's ally runs settled stayed in the inbox and were handed on. | I2: settled ally rows are handed back at start and kept from every run. |
| R1 F005 | A slip guard exempted a this-build record by its time alone. | Kept from round 1: only a record without `acted` (a build before the acks) has the exemption. |
| R1 F006, R2 F006 | A `tower_done` covered events in memory only, then before its note was written. | I2: the note row carries `covers` and is written first; the record's copy follows. |
| R1 F007 | The return flag hid the reply header in the head's view. | Kept from round 1: the flag is read off the body like the crash flag. |
| R5 F001 | The claim's brief read the messages before it waited on Herdr; a sender who fell meanwhile still had them in the answer. | I5: the brief reads them through the gate after its last wait. |
| R5 F002 | A forward whose receipt was lost closed its ask; the retry opened another, and the tower kept the first. | I4: an unknown outcome keeps the ask, and the retry goes under it. |
| R5 F010 | Two sends with one text, one expecting a reply, had one id; the receiver kept one. | I4: the header flags the receiver reads are in the id. |
| R5 F011 | **Deliver again** could leave more waiting rows than the cap. | The cap holds for a row put back. |
| R6 F002b | Two tries of one forward at once: one delivered, the other failed for certain after it and closed the ask the tower held. | I4: the ask counts every try, and only a delivery that failed as a whole closes it. |
| R6 F011b | The cap dropped an event a run held, and could drop a row just put back. | The cap drops neither. |
| R6 (gate) | The ledger's pick saw a message's body before the gate. | I5: the pick sees id and device. |
| R6 (quiet) | The head's notice parked again opened another ask, leaving the first with nothing that carried it. | The notice's ask is kept by its key in the queue, as its copy is. |
| R7 (a) | A notice parked again with another `supersedes` went under the first ask as a retry; one parked again in its 23rd hour kept a copy whose ask closed an hour later. | The key holds the `supersedes`; a park renews the ask with its copy. |
| R7 (b) | A try a server that went left under way stayed counted for good, and its ask showed nothing. | I4: the next start ends it as unknown, and the ask is marked unconfirmed. |
| F008 (each round) | The docs promised more than the code did. | how-it-works says what this record defines, including what stays open. |
| R2 F009 | A call that answered while an ally pane closed lost its settle. | I7: the run is held from the moment its token goes, before the first wait. |

## Left open

- **Link sends to a device** (`tower_send {device}`) go to the other computer's link holder, whose inbox does not read `dlv`.
  A retry of such a send after an unknown outcome may reach the device twice.
  The holders' protocol is shared with released builds, so its dedupe is a change of its own.
- **Receivers of older builds** (a pi whose sb predates `deliveryseen.ts`, a tower of an older server) show a duplicate as before.
- **A retry the next run words differently** is another send with another id: its receiver gets both. Only a send whose text is the event's own (a forward) or that the run repeats as it was is deduped.
- The headless tower with `pane: ""` that does not re-seat after a restart is a separate gap, outside this record.

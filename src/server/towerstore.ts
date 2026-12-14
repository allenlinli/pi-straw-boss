import type { Requester } from "../autostate.ts";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, rmSync, statSync, writeSync } from "node:fs";
import { dirname, join } from "node:path";
import { boardPath } from "../train/board.ts";
import { HEAD_KEY } from "../headkey.ts";
import type { LedgerRow } from "../opener.ts";
import type { TrainDeployment } from "../train/targets.ts";
import { renameInto, secretDir, type Slot } from "./record.ts";

// What the tower service keeps on disk (docs/specs/2026-10-26-sb-backend.md, State): `tower/<workspace id>/` in the server's slot, mode 700, each file written by rename, mode 600. The head tower keeps the same files in
// `head/` (docs/specs/2026-11-04-head-tower.md, State): `bindDir` tells the store which key is the head's, so every function below, and every module that finds a service's folder by `towerDir`, reaches it.
// `service.json` (the identity, its pane and tab, and the next event sequence number), `queue/` (events that arrived for the identity, `queue/parked/` the ones a crash parked),
// `seen.jsonl` (the intercom messages taken, for dedupe), `runs/<run id>.json`, `notes.jsonl` (handoff notes), and `opened.json` (the opener's ledger).

/** A tower service that has no tab for 24 h is forgotten with its queue; events and ledger entries are kept this long. */
export const KEEP_MS = 24 * 3600_000;
/** The most events a workspace's queue holds: past it the oldest go first. B4 queues and nothing reads; B5 reads it (see the spec, Queueing and concurrency, B4's backlog). */
export const MAX_QUEUE = 1000;

export interface ServiceRecord {
	workspace: string;
	label: string;
	/** The tower identity's intercom id and name. */
	id: string;
	name: string;
	/** The standing pane and its tab. */
	pane: string;
	tab: string;
	/** The standing pane's folder: where a main the opener starts runs when the workspace has no checkout path. */
	cwd?: string;
	created: string;
	/** The next event sequence number. */
	seq: number;
	/** Set while a resident tower of an older build still holds the workspace: the identity is registered once that session leaves. */
	waiting?: true;
	/** `head` for the head tower's service (its workspace is the head workspace, its folder `head/`); absent for a workspace tower. */
	kind?: "head";
	/** The idle close took the pane (towerstow.ts): under headless runs only such a viewer comes back, as a fresh one. Dropped when a pane is made again. */
	stowed?: true;
}
/** What wakes a run (the spec, Wake triggers): an intercom message, the boss typing into the tower, a notice the server raises, a follow-up the last run asked for. */
/** `link` is a teammate's message an ally run was given: it lives in the link inbox, never in this queue. */
export type EventKind = "intercom" | "boss" | "notice" | "timer" | "link";
/** One event the service queued. */
export interface QueuedEvent {
	id: string;
	seq: number;
	kind: EventKind;
	/** The sender of an intercom message, or the boss. */
	from?: { id: string; name?: string };
	/** sb's note on the call (a route's guidance, why code could not deliver it), delivered with (but never part of) the original intercom text; `routeNotice` is its name in a queue an older server wrote. */ note?: string; routeNotice?: string; /** A car slip the sb server tried to deliver by code: the key its forward's delivery id was made from (towerdirect.ts `derivedId`), which the run's forward reuses so the integrator keeps one copy (RV-F003). */ dlv?: string;
	text: string;
	at: string;
	/** The broker's message id (intercom events). */
	messageId?: string;
	/** The run that has it in its session; it stays here until that run ends well, so a crash can give it back. */
	taken?: { run: string; at: string };
	/** Runs that ended holding it unsettled (crashed, timed out, or ended without acting on it; runend.ts `finish`): two park it. */
	crashes?: number;
	/** Parked (two returns, or a call still under way past the grace): it is offered to no run; Deliver again clears it in the same row (docs/specs/2026-11-29-tower-delivery.md). */
	parked?: true;
	/** Put back by Deliver again: the boss asked for it, so the queue's cap never drops it (MIDRUN6-F011b). */
	again?: true;
	/** `crash` once a run that had it died, `returned` once a run that took it ended without acting on it or a note: the next brief says so. */
	flag?: "crash" | "returned";
	/** A boss event that is a press of a wait card: the comms draw it as the boss's button, not as typed words (docs/specs/2026-11-07-wait-cards.md). */
	press?: true;
	/** A boss event the standing pane's own prompt posted: the boss wrote it at this tower's pane (the GUI's composer and another pi name none), so the run may show him a wait card there (runmode.ts, `boss_wait_ask`). */
	/** Where the boss wrote it: the standing pane's prompt (`pane`, headless runs off), a viewer on this computer, or its page. */
	door?: "viewer" | "page" | "pane";
	/** Who sent a boss event over the control socket, as the request reported it (auto mode records it; docs/specs/2026-11-09-auto-mode.md, §2). */
	requester?: Requester;
	/** A parked notice (headless runs, docs/specs/2026-11-23-f-entry.md §2.5): it wakes no run, and the next run there, woken by any other event, takes it. */
	quiet?: true;
	/** The event is stale (the auto watch's notice of a period that ended): the run that holds it may finish it, but it goes when that run ends, whatever the outcome, and no other run is offered it (AW-D21). */
	drop?: true;
}

/** A file name for a Herdr id: ids are short counters, but nothing a caller sends may leave the folder. */
export const safe = (id: string) => id.replace(/[^A-Za-z0-9_-]/g, (c) => `.${c.charCodeAt(0).toString(16)}`);
export const towersDir = (slot: Slot) => join(slot.dir, "tower");
export const headDir = (slot: Slot) => join(slot.dir, "head");
export { HEAD_KEY };
/** The keys (a Herdr workspace id per slot) whose service keeps its files somewhere else than `tower/<id>/`: the head's, while its service stands. */
const bound = new Map<string, string>();
const boundKey = (slot: Slot, workspace: string) => `${slot.dir}\0${workspace}`;
export const bindDir = (slot: Slot, workspace: string, dir: string): void => void bound.set(boundKey(slot, workspace), dir);
export const unbindDir = (slot: Slot, workspace: string): void => void bound.delete(boundKey(slot, workspace));
/** A service's folder: the head's for its constant key, else the one the key is bound to, else `tower/<id>/`. */
export const towerDir = (slot: Slot, workspace: string) => (workspace === HEAD_KEY ? headDir(slot) : bound.get(boundKey(slot, workspace)) ?? join(towersDir(slot), safe(workspace)));
/** Where a service record lives, by what the record says it is and not by what its key is bound to: a reused workspace id cannot send a tower's record into `head/` or the head's into `tower/<id>/` (HH1-F001, F004). */
const recordDir = (slot: Slot, workspace: string, kind?: "head") => (kind === "head" ? headDir(slot) : join(towersDir(slot), safe(workspace)));
const SERVICE = "service.json", OPENED = "opened.json";
/** What the ally runs of a workspace keep apart from the local run's files (allyroute.ts): their questions to local sessions, the answers to bring back, and the mains they opened. */
export const ALLY_FILES = ["ally-routes.json", "ally-answers.json", "ally-opened.json"] as const;

const readJson = <T>(file: string): T | undefined => {
	try {
		return JSON.parse(readFileSync(file, "utf8")) as T;
	} catch {
		return undefined;
	}
};
/** Written whole by rename, flushed to disk first: a reader never sees half a file, and a crash after the call loses nothing. */
export const writeDurable = (file: string, value: unknown): void => writeDurableText(file, JSON.stringify(value));
export function writeDurableText(file: string, text: string): void {
	const temp = `${file}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
	const fd = openSync(temp, "wx", 0o600);
	try {
		writeSync(fd, text);
		fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	try {
		renameInto(temp, file);
	} catch (error) {
		rmSync(temp, { force: true });
		throw error;
	}
}
export const ensureDir = (dir: string) => {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700);
};

const isService = (value: unknown): value is ServiceRecord => {
	const v = value as Partial<ServiceRecord> | undefined;
	return typeof v === "object" && v !== null && typeof v.workspace === "string" && typeof v.id === "string" && typeof v.pane === "string" && typeof v.tab === "string" && typeof v.seq === "number";
};
export function readService(slot: Slot, workspace: string): ServiceRecord | undefined {
	const found = readJson<unknown>(join(towerDir(slot, workspace), SERVICE));
	return isService(found) ? found : undefined;
}
export function writeService(slot: Slot, service: ServiceRecord): void {
	if (service.kind !== "head") secretDir(towersDir(slot));
	const dir = recordDir(slot, service.workspace, service.kind);
	ensureDir(dir);
	writeDurable(join(dir, SERVICE), service);
}
/** Deletes `service.json` only: the queue stays for 24 h, so a tower reopened in that time gets it. `kind` is the record's: the head's is in `head/`, a tower's in `tower/<id>/`. */
export const deleteService = (slot: Slot, workspace: string, kind?: "head") => rmSync(join(recordDir(slot, workspace, kind), SERVICE), { force: true });
/** Every workspace that has a service record, a workspace tower's: a `kind: "head"` record found in `tower/<id>/` (a write that raced a close) is not a second head. */
export function listServices(slot: Slot): ServiceRecord[] {
	let names: string[] = [];
	try {
		names = readdirSync(towersDir(slot));
	} catch { /* none yet */ }
	return names.flatMap((name) => {
		const found = readJson<unknown>(join(towersDir(slot), name, SERVICE));
		return isService(found) && found.kind !== "head" ? [found] : [];
	});
}

/** The head tower's service record in `head/`, when it has one: the key it is bound to is the Herdr workspace id the record names. */
export function readHeadService(slot: Slot): ServiceRecord | undefined {
	const found = readJson<unknown>(join(headDir(slot), SERVICE));
	return isService(found) && found.kind === "head" ? found : undefined;
}

const queueDir = (slot: Slot, workspace: string) => join(towerDir(slot, workspace), "queue");
const PAD = 10;
const seqOf = (name: string) => Number(/^(\d+)-/.exec(name)?.[1] ?? NaN);
const parkedDir = (slot: Slot, workspace: string) => join(queueDir(slot, workspace), "parked");
const nameOf = (event: Pick<QueuedEvent, "seq" | "id">) => `${String(event.seq).padStart(PAD, "0")}-${event.id}.json`;
const rowsIn = (dir: string): [string, QueuedEvent][] => {
	let names: string[] = [];
	try {
		names = readdirSync(dir).filter((name) => name.endsWith(".json")).sort();
	} catch { /* empty */ }
	return names.flatMap((name) => ((event) => (event && typeof event.text === "string" ? [[name, event] as [string, QueuedEvent]] : []))(readJson<QueuedEvent>(join(dir, name))));
};
/**
 * The queued events of a workspace, oldest first; with `parked`, the parked ones instead. A parked event is a row of `queue/` with `parked` set, so parking and unparking are one rename each (docs/specs/2026-11-29-tower-delivery.md, I1);
 * `queue/parked/` holds the rows an earlier build parked, read as parked, and the row of `queue/` wins where both have one (a crash between an earlier build's two steps, or after a transition here wrote the new row).
 */
export function readQueue(slot: Slot, workspace: string, parked = false): QueuedEvent[] {
	const rows = rowsIn(queueDir(slot, workspace));
	if (!parked) return rows.flatMap(([, e]) => (e.parked ? [] : [e]));
	const here = new Set(rows.map(([name]) => name));
	return [...rows.flatMap(([, e]) => (e.parked ? [e] : [])), ...rowsIn(parkedDir(slot, workspace)).flatMap(([name, e]) => (here.has(name) ? [] : [{ ...e, parked: true as const }]))].sort((a, b) => a.seq - b.seq);
}
/** Writes an event's file again (its `taken` mark, a crash count), flushed. */
export function updateEvent(slot: Slot, workspace: string, event: QueuedEvent): void {
	writeDurable(join(queueDir(slot, workspace), nameOf(event)), event);
}
/** An earlier build's parked copy goes only after the row that replaces it is written (I1), and with the row: it would read as parked again. */
const dropLegacy = (slot: Slot, workspace: string, event: Pick<QueuedEvent, "seq" | "id">) => rmSync(join(parkedDir(slot, workspace), nameOf(event)), { force: true });
/** Removes an event that is done (or dropped). */
export function removeEvent(slot: Slot, workspace: string, event: Pick<QueuedEvent, "seq" | "id">): void {
	rmSync(join(queueDir(slot, workspace), nameOf(event)), { force: true });
	dropLegacy(slot, workspace, event);
	const state = known.get(queueDir(slot, workspace));
	if (state && state.count > 0) state.count--;
}
/** Parks an event in its own row: it is no longer offered. */
export function parkEvent(slot: Slot, workspace: string, event: QueuedEvent): void {
	const { taken: _taken, ...rest } = event;
	writeDurable(join(queueDir(slot, workspace), nameOf(event)), { ...rest, parked: true });
	dropLegacy(slot, workspace, event);
}
/** Puts a parked event back in the queue (Deliver again): one rewrite of its row, so a crash leaves it parked or queued, never neither. It waits again, and the waiting cap holds as for an append (MIDRUN5-F011). */
export function unparkEvent(slot: Slot, workspace: string, event: QueuedEvent, max = MAX_QUEUE): void {
	const { taken: _taken, crashes: _crashes, parked: _parked, ...rest } = event;
	writeDurable(join(queueDir(slot, workspace), nameOf(event)), { ...rest, again: true });
	dropLegacy(slot, workspace, event);
	capWaiting(queueDir(slot, workspace), max, nameOf(event));
}
export const dropParked = removeEvent;
/** The head's ledger of the notices a head run finished well (`told.json` in `head/`): the auto watch counts its notice as told only when its key is here (AW-D20). Newest last. */
const TOLD = "told.json", TOLD_KEPT = 50;
export function readTold(slot: Slot): string[] {
	const list = readJson<unknown>(join(headDir(slot), TOLD));
	return Array.isArray(list) ? list.filter((k): k is string => typeof k === "string") : [];
}
export function addTold(slot: Slot, key: string): void {
	ensureDir(headDir(slot));
	writeDurable(join(headDir(slot), TOLD), [...readTold(slot).filter((k) => k !== key), key].slice(-TOLD_KEPT));
}
/** The events that wait (taken ones too), the parked ones apart. */
export const queueLength = (slot: Slot, workspace: string): number => readQueue(slot, workspace).length;
/** Per queue folder, what this process knows of it: the newest sequence number, the count of rows, and the parked ones its last drop counted, so an append reads the folder once, not at every event. */
const known = new Map<string, { top: number; count: number; parked?: number }>();
const look = (dir: string) => {
	const found = known.get(dir);
	if (found && statSync(dir, { throwIfNoEntry: false })) return found;
	let top = -1, count = 0;
	for (const name of readdirSync(dir)) {
		if (!name.endsWith(".json")) continue;
		count++;
		top = Math.max(top, Number.isFinite(seqOf(name)) ? seqOf(name) : -1);
	}
	const fresh: { top: number; count: number; parked?: number } = { top, count };
	known.set(dir, fresh);
	return fresh;
};
/** The waiting cap: past `max` waiting rows the oldest go, never `keep` (the row just queued or put back), a parked row, one a run holds, or one Deliver again put back; with only those left the queue holds more until one goes (MIDRUN6-F011b). */
const capWaiting = (dir: string, max: number, keep: string) => {
	const rows = rowsIn(dir), state = look(dir), waiting = rows.filter(([, e]) => !e.parked), over = waiting.filter(([name, e]) => name !== keep && !e.taken && !e.again).slice(0, Math.max(0, waiting.length - max));
	for (const [name] of over) rmSync(join(dir, name), { force: true });
	(state.count = rows.length - over.length), (state.parked = rows.length - waiting.length);
};
/**
 * Queues one event: the sequence number is the service's next one (or past the newest file still there, since a reopened tower's service starts again at 0 beside a kept queue),
 * the file is flushed before the call returns, and the service record carries the next number. A queue past `max` waiting events drops its oldest waiting ones: a parked row is no part of the cap and is kept for Deliver again
 * until the 24-hour purge (MIDRUN4-F011). Returns the event as written.
 */
export function appendEvent(slot: Slot, service: ServiceRecord, event: Omit<QueuedEvent, "seq" | "id">, max = MAX_QUEUE): QueuedEvent {
	const dir = queueDir(slot, service.workspace);
	ensureDir(towerDir(slot, service.workspace));
	ensureDir(dir);
	const state = look(dir);
	const seq = Math.max(service.seq, state.top + 1);
	const id = createHash("sha256").update(`${event.from?.id ?? ""}\n${event.messageId ?? randomBytes(8).toString("hex")}\n${event.text}`).digest("hex").slice(0, 16);
	const written: QueuedEvent = { id, seq, ...event };
	writeDurable(join(dir, nameOf(written)), written);
	state.top = seq;
	state.count++;
	if (state.count - (state.parked ?? 0) > max) capWaiting(dir, max, nameOf(written));
	service.seq = seq + 1;
	writeDurable(join(towerDir(slot, service.workspace), SERVICE), service);
	return written;
}
/**
 * Parks a quiet event for a workspace that may have no service (headless runs): it is written to the queue folder only, never to `service.json`, so no service is made. One with the same `messageId` that waits
 * already is replaced (a daily sweep does not stack copies). It goes with the queue's 24 hours like any other.
 */
export function appendQuiet(slot: Slot, workspace: string, event: Omit<QueuedEvent, "seq" | "id" | "quiet"> & { messageId: string }): QueuedEvent {
	const dir = queueDir(slot, workspace);
	ensureDir(towerDir(slot, workspace));
	ensureDir(dir);
	for (const old of readQueue(slot, workspace)) if (old.quiet && !old.taken && old.messageId === event.messageId) removeEvent(slot, workspace, old);
	const state = look(dir), seq = state.top + 1;
	const written: QueuedEvent = { id: createHash("sha256").update(`quiet\n${event.messageId}\n${seq}`).digest("hex").slice(0, 16), seq, ...event, quiet: true };
	writeDurable(join(dir, nameOf(written)), written);
	state.top = seq;
	state.count++;
	return written;
}
/** Removes queued events older than KEEP_MS (their files' mtime) from every workspace folder, `queue/parked/` included (a folder inside `queue/` is never removed as a file). Returns how many went. */
export function purgeQueues(slot: Slot, now: number): number {
	let gone = 0, names: string[] = [];
	try {
		names = readdirSync(towersDir(slot));
	} catch { /* none */ }
	for (const base of [...names.map((name) => join(towersDir(slot), name)), headDir(slot)]) {
		const queue = join(base, "queue");
		for (const dir of [queue, join(queue, "parked")]) {
			let files: string[] = [];
			try {
				files = readdirSync(dir);
			} catch { continue; }
			for (const file of files) {
				const stat = statSync(join(dir, file), { throwIfNoEntry: false });
				if (!stat || stat.isDirectory() || now - stat.mtimeMs <= KEEP_MS) continue;
				rmSync(join(dir, file), { force: true });
				known.delete(queue);
				gone++;
			}
		}
	}
	return gone;
}
const countFiles = (dir: string): number => {
	let n = 0;
	for (const e of readdirSync(dir, { withFileTypes: true })) n += e.isDirectory() ? countFiles(join(dir, e.name)) : 1;
	return n;
};
/** The flag is off: every workspace's `service.json`, queue (parked events too), runs, notes, expectations, timer, dedupe ledger, opener's ledger and the head's told ledger go, the head's in `head/` with them, but not its conversation, memory, asks, or chapters (message text stays on disk with no time limit otherwise). Returns how many files went. */
export function purgeAll(slot: Slot): number {
	let gone = 0, names: string[] = [];
	try {
		names = readdirSync(towersDir(slot));
	} catch { /* none */ }
	for (const dir of [...names.map((name) => join(towersDir(slot), name)), headDir(slot)]) {
		for (const entry of ["queue", "runs", SERVICE, OPENED, "notes.jsonl", "expects.json", "timer.json", "seen.jsonl", "deliveries", TOLD, ...ALLY_FILES]) {
			const path = join(dir, entry), stat = statSync(path, { throwIfNoEntry: false });
			if (!stat) continue;
			gone += stat.isDirectory() ? countFiles(path) : 1;
			rmSync(path, { recursive: true, force: true });
		}
		known.delete(join(dir, "queue"));
	}
	return gone;
}

/** Whether a ledger row is kept at `now`: one of the last 24 h, and a train's open while its trainboard is kept, so a train left overnight can still be taken back after a restart (trainrestart-F004). */
const live = (slot: Slot, e: LedgerRow, now: number) => now - e.at <= KEEP_MS || (e.outcome === "opened" && !!e.opened?.train && ((t) => { try { return existsSync(dirname(boardPath(slot.stateDir, t.project, t.code))); } catch { return false; } })(e.opened.train));
/** The opener's ledger of one workspace: the entries of the last 24 h, and trains' opens while their trainboards are kept. `file` is the ally runs' ledger when it is theirs (allyroute.ts). */
export function readLedger(slot: Slot, workspace: string, now: number, file: string = OPENED): LedgerRow[] {
	const found = readJson<{ entries?: LedgerRow[] }>(join(towerDir(slot, workspace), file));
	return (Array.isArray(found?.entries) ? found.entries : []).filter((e) => typeof e?.key === "string" && typeof e.at === "number" && live(slot, e, now));
}
/** The opens of a train in every tower's opener ledger, as `readLedger` keeps rows, each with its ledger file and what that file holds. */
function trainOpens(slot: Slot, project: string, code: string, now: number, includeReserved = false): { file: string; found: { entries: LedgerRow[] }; e: LedgerRow }[] {
	let names: string[] = [];
	try { names = readdirSync(towersDir(slot)); } catch { /* none */ }
	const rows = names.flatMap((name) => {
		const file = join(towersDir(slot), name, OPENED), found = readJson<{ entries?: LedgerRow[] }>(file);
		return found && Array.isArray(found.entries) ? found.entries.map((e) => ({ file, found: found as { entries: LedgerRow[] }, e })) : [];
	});
	return rows.filter(({ e }) => typeof e?.at === "number" && live(slot, e, now) && (e.outcome === "opened" || includeReserved) && e.opened?.train?.project === project && e.opened.train.code === code).sort((a, b) => a.e.at - b.e.at);
}
/** The newest train open with its `kept` facts (carlanding.ts `landedNow`, trainrestart-F002). Only the once-per-code check also counts an unconfirmed replacement; it permits no joins or landings. */
export function trainOpenOf(slot: Slot, project: string, code: string, now: number, mode?: "include-reserved"): LedgerRow["opened"] {
	return trainOpens(slot, project, code, now, mode === "include-reserved").at(-1)?.e.opened;
}
/** A join and its deployment requirements persist together. A return/drop changes only the plan, never the heads the train may set. */
export function joinTrainOpen(slot: Slot, project: string, code: string, head: string, now: number, deployment?: TrainDeployment): void {
	const files = new Map<string, { entries: LedgerRow[] }>();
	for (const { file, found, e } of trainOpens(slot, project, code, now)) {
		const kept = e.opened?.kept;
		if (!kept || !Array.isArray(kept.heads)) continue;
		if (!kept.heads.includes(head) && !kept.joined?.includes(head)) {
			if (deployment?.cars[head] === null) continue;
			kept.joined = [...(Array.isArray(kept.joined) ? kept.joined : []), head].slice(0, 64);
		} else if (!deployment) continue;
		if (deployment) kept.deployment = deployment;
		files.set(file, found);
	}
	for (const [file, found] of files) writeDurable(file, found);
}
export function putLedger(slot: Slot, workspace: string, entry: LedgerRow, now: number, file: string = OPENED): void {
	const entries = [...readLedger(slot, workspace, now, file).filter((e) => e.key !== entry.key), entry];
	ensureDir(towerDir(slot, workspace));
	writeDurable(join(towerDir(slot, workspace), file), { entries });
}

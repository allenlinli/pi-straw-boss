import { carFileName, type CarFile, endOf, type NoticeRecord, slipsInText, validateCarFile, validateNoticeRecord } from "../train/cars.ts";
import { isName, isObject } from "../train/spec.ts";
import type { ForwardRecord } from "./carbook.ts";
import type { SavedBook, SavedForward, SavedLife } from "./carstore.ts";

// What the car book keeps across a restart (todo #189), and what a start makes of it. The disk keeps the work, never the trust: a process of the same user can write the copy and read its key, so nothing in it is a fact (review round 2, F001).
//   - A saved forward comes back as a send, not as a forward: the tower identity that made it sends it again to its integrator (`Redelivery`, carbook.ts `redeliverTick`), and only a send the broker confirms that very session took makes it a forward
//     the book holds. The integrator then sets its car's state again from it, through the live checks.
//   - A saved car comes back as history, `unconfirmed (restart)`: a reader sees its states, and nothing rests on them (no set, no notice, no step). Its notices come back pending, with their attempts, and never as delivered or told to the tower
//     (F002); a `dropped` or `landed` and what follows it do not come back at all (F003). A car the integrator sets again from a confirmed forward replaces its history.
//   - Train opens are not kept: a train is the book's again only when the tower opens it again (a repeated open, whose remote is not read), so `landed` is checked only against a remote an open in this server's life read (F006).
// Only live records are saved: a forward for the 24 hours it counts, and the forward of a car that has not ended for as long as the car is kept; a car until three days after it ended or a week after its last state. The newest that fit under the
// byte cap of the copy are kept (F005).

/** How long a forward counts (carbook.ts), and how many are kept. */
export const FORWARD_KEEP_MS = 24 * 3600_000, MAX_FORWARDS = 512;
/** A car that ended is kept this long after its end, one that has not this long after its last state; a train this long after its open unless a kept car rode it. */
export const ENDED_KEEP_MS = 3 * 24 * 3600_000, LIVE_KEEP_MS = 7 * 24 * 3600_000, TRAIN_KEEP_MS = 3 * 24 * 3600_000;
/** How long after a start a saved forward is sent again, at most: past it the server gives up on it, and its coordinator sends the slip again. */
export const REDELIVER_MS = 3600_000;
/** The longest forward text taken back (a tower's forward carries the slips of a few cars). */
const MAX_TEXT = 256 * 1024;
/** How far after the load a saved moment may be, for a clock set back since: a later one would keep a record past its age. */
const SKEW_MS = 10 * 60_000;
/** What the envelope of the copy (its version, seal and folding) may add to the records. */
const ENVELOPE = 4096;
const FWD_RE = /^[0-9a-f]{16}$/, SESSION_RE = /^[A-Za-z0-9_.:@-]{1,128}$/, PAST_RE = /^#[1-9][0-9]{0,5}$/;
const text = (v: unknown, max: number): v is string => typeof v === "string" && v.trim() !== "" && v.length <= max && !/[\u0000-\u001f\u007f]/.test(v);

/** One life of the book, as the book holds it: with the forward its slip came in. */
export interface Life { project: string; key: string; file: CarFile; notice?: NoticeRecord; sent: ForwardRecord }
/** A saved life a start took back: history only. `endedAt` is when its saved states ended, kept for its age when the end itself is not taken back. */
export interface Unconfirmed { project: string; key: string; file: CarFile; notice?: NoticeRecord; endedAt?: string }
/** A saved forward to send again to one session it went to. */
export interface Redelivery { fwd: string; from: string; to: string; text: string; at: number; via?: string }
export interface Dropped { what: string; why: string }
export interface Restored { lives: Unconfirmed[]; redeliveries: Redelivery[]; dropped: Dropped[] }

const ageOf = (at: string | number, now: number) => now - (typeof at === "number" ? at : Date.parse(at));
/** Whether a car is still kept: ended three days ago at most (`endedAt` when its end is not in the file), or changed a week ago at most. */
export function liveLife(file: CarFile, now: number, endedAt?: string): boolean {
	const ended = endedAt ?? endOf(file)?.at, last = file.states.at(-1)?.at;
	if (ended && ageOf(ended, now) >= ENDED_KEEP_MS) return false;
	return last !== undefined && ageOf(last, now) < LIVE_KEEP_MS;
}
export const liveForward = (f: { at: number }, now: number) => ageOf(f.at, now) < FORWARD_KEEP_MS;
const savedForward = (f: Pick<ForwardRecord, "fwd" | "from" | "to" | "text" | "at" | "via">): SavedForward => ({ fwd: f.fwd, from: f.from, to: [...f.to], text: f.text, at: f.at, ...(f.via ? { via: f.via } : {}) });
const savedLife = (l: Unconfirmed | Life): SavedLife => ({ project: l.project, key: l.key, file: l.file, ...(l.notice ? { notice: l.notice } : {}) });
const forwardKey = (f: SavedForward) => `${f.fwd}\0${f.from}\0${f.to.join(",")}\0${f.at}`;
/** What one record adds to the copy: its JSON inside the copy's sealed string, which folds it once more. */
const sizeOf = (x: unknown) => Buffer.byteLength(JSON.stringify(JSON.stringify(x))) + 2;

export interface Keep { forwards: readonly ForwardRecord[]; lives: readonly Life[]; unconfirmed: readonly Unconfirmed[]; redeliveries: readonly Redelivery[] }
/**
 * The saved copy of what the book keeps (see the header), under `maxBytes`: the cars newest first, each with the forward of a car that has not ended, then the forwards of cars not received yet, newest first, while they fit. The book's own
 * cars and the history a start took back are both work to keep, and so are the forwards a start still sends again.
 */
export function savedOf(now: number, k: Keep, maxBytes = Infinity): SavedBook {
	const newest = <T>(list: readonly T[], at: (x: T) => string | number) => [...list].sort((a, b) => ageOf(at(a), now) - ageOf(at(b), now));
	const cars: { life: SavedLife; forward?: SavedForward; at: string }[] = [
		...k.lives.filter((l) => liveLife(l.file, now)).map((l) => ({ life: savedLife(l), ...(endOf(l.file) ? {} : { forward: savedForward(l.sent) }), at: l.file.states.at(-1)?.at ?? "" })),
		...k.unconfirmed.filter((l) => liveLife(l.file, now, l.endedAt)).map((l) => ({ life: savedLife(l), at: l.file.states.at(-1)?.at ?? "" })),
	];
	const loose = [...k.forwards.filter((f) => liveForward(f, now)).map(savedForward), ...k.redeliveries.map((r) => savedForward({ ...r, to: [r.to] }))];
	let room = maxBytes - ENVELOPE;
	const keptCars = new Set<SavedLife>(), keptForwards = new Map<string, SavedForward>();
	const take = (size: number) => (size <= room ? ((room -= size), true) : false);
	for (const c of newest(cars, (x) => x.at)) {
		const extra = c.forward && !keptForwards.has(forwardKey(c.forward)) ? c.forward : undefined;
		if (!take(sizeOf(c.life) + (extra ? sizeOf(extra) : 0))) continue;
		keptCars.add(c.life);
		if (extra) keptForwards.set(forwardKey(extra), extra);
	}
	for (const f of newest(loose, (x) => x.at)) if (!keptForwards.has(forwardKey(f)) && keptForwards.size < MAX_FORWARDS * 2 && take(sizeOf(f))) keptForwards.set(forwardKey(f), f);
	return { v: 2, savedAt: new Date(now).toISOString(), forwards: [...keptForwards.values()].sort((a, b) => a.at - b.at), cars: cars.flatMap((c) => (keptCars.has(c.life) ? [c.life] : [])) };
}

/** A saved forward, its slips read again with today's reader from its text; or why it is not taken. */
function forwardFrom(x: unknown, now: number): (SavedForward & { heads: string[] }) | string {
	if (!isObject(x)) return "it is no forward record";
	if (typeof x.fwd !== "string" || !FWD_RE.test(x.fwd)) return "its event id is not the 16 hex the tower's code stamps";
	if (typeof x.from !== "string" || !SESSION_RE.test(x.from)) return "its sender is not a session id as the tower's code stamps it";
	if (!Array.isArray(x.to) || !x.to.length || x.to.length > 20 || !x.to.every((t) => text(t, 128))) return "its recipients are not 1 to 20 session ids";
	if (typeof x.at !== "number" || !Number.isFinite(x.at) || x.at > now + SKEW_MS) return "its time is not a moment before the load";
	if (typeof x.text !== "string" || x.text.length > MAX_TEXT) return `its text is not a text of at most ${MAX_TEXT} characters`;
	if (x.via !== undefined && !text(x.via, 128)) return "its workspace is not a workspace id";
	const slips = slipsInText(x.text);
	if (!slips.length) return "it carries no car slip (read again from the text the tower forwarded)";
	return { fwd: x.fwd, from: x.from, to: [...(x.to as string[])], text: x.text, at: x.at, ...(typeof x.via === "string" ? { via: x.via } : {}), heads: slips.map((s) => s.head) };
}

/** A saved life as history: its states cut before a `dropped` or `landed` (F003), its notices pending (F002); or why it is not taken. */
function lifeFrom(x: unknown, now: number): { life: Unconfirmed; first?: string; ended: boolean; noticeWrong?: string } | string {
	if (!isObject(x) || !isName(x.project) || typeof x.key !== "string") return "it is no car of the book";
	const bad = validateCarFile(x.file);
	if (bad.length) return bad.slice(0, 3).join("; ");
	const file = structuredClone(x.file) as unknown as CarFile, project = x.project;
	if (file.project !== project) return `its project is ${file.project}, not ${project}`;
	if (file.states.some((st) => Date.parse(st.at) > now + SKEW_MS)) return "a state of it is set after the load";
	const name = carFileName(file.app, file.car.head);
	if (x.key !== name && !(x.key.startsWith(name) && PAST_RE.test(x.key.slice(name.length)))) return `its key ${x.key.slice(0, 80)} is not the name of its car file`;
	const end = endOf(file), cut = file.states.findIndex((s) => s.state === "dropped" || s.state === "landed");
	const wrong = x.notice === undefined ? [] : validateNoticeRecord(x.notice), noticeWrong = wrong.length ? wrong.slice(0, 3).join("; ") : undefined;
	let notice: NoticeRecord | undefined;
	if (x.notice !== undefined && !noticeWrong) {
		notice = { v: 1, states: {} };
		for (const [state, record] of Object.entries((x.notice as unknown as NoticeRecord).states)) {
			if (!record || (cut >= 0 && file.states.slice(cut).some((s) => s.state === state))) continue;
			// A delivery or a tower's answer on disk is no fact: the notice is pending, and its attempts stay as history.
			notice.states[state as keyof NoticeRecord["states"]] = { ...(record.id ? { id: record.id } : {}), attempts: record.attempts, ...(record.tower ? { tower: record.tower } : {}) };
		}
	}
	if (cut >= 0) file.states = file.states.slice(0, cut);
	if (!file.states.length) return "it holds no state before its dropped or landed, which a start does not take back";
	return { life: { project, key: x.key, file, ...(notice ? { notice } : {}), ...(end ? { endedAt: end.at } : {}) }, first: file.states[0]?.by.session, ended: end !== undefined, ...(noticeWrong ? { noticeWrong } : {}) };
}

/** What a start takes back of the saved copy (see the header); or why the copy is refused whole. */
export function restoredOf(saved: unknown, now: number): Restored | { refused: string } {
	if (!isObject(saved) || saved.v !== 2 || !Array.isArray(saved.forwards) || !Array.isArray(saved.cars)) return { refused: "its content is not a car book of this version" };
	const dropped: Dropped[] = [], lives: Unconfirmed[] = [], keys = new Set<string>();
	// Each saved car, by project, head and the session that set its first state: whether it ended decides whether its forward is sent again.
	const cars = new Map<string, boolean>();
	for (const [i, x] of saved.cars.entries()) {
		const got = lifeFrom(x, now);
		const label = isObject(x) && isObject(x.file) && isObject(x.file.car) ? `car ${String((x.file.car.tickets as unknown[] | undefined)?.[0]).slice(0, 40)} (${String(x.project).slice(0, 64)}/${String(x.file.app).slice(0, 64)})` : `car ${i + 1}`;
		if (typeof got === "string") { dropped.push({ what: label, why: got }); continue; }
		const { life, first, ended, noticeWrong } = got, key = `${life.project}\0${life.key}`;
		if (keys.has(key)) { dropped.push({ what: label, why: "the copy holds it twice" }); continue; }
		keys.add(key);
		if (noticeWrong) dropped.push({ what: `the notice record of ${label}`, why: noticeWrong });
		if (!liveLife(life.file, now, life.endedAt)) continue;
		const car = `${life.file.car.head}\0${first}`;
		cars.set(car, (cars.get(car) ?? false) || ended);
		lives.push(life);
	}
	const redeliveries: Redelivery[] = [], seen = new Set<string>();
	for (const [i, x] of saved.forwards.entries()) {
		const f = forwardFrom(x, now);
		if (typeof f === "string") { dropped.push({ what: `forward ${i + 1} (${isObject(x) ? String(x.fwd).slice(0, 16) : "?"})`, why: f }); continue; }
		for (const to of f.to) {
			// Sent again to a session whose car of it has not ended, or that has not set a car of it yet while the forward still counts; never for a car that ended there.
			const state = f.heads.map((h) => cars.get(`${h}\0${to}`));
			const go = state.some((ended) => ended === false) || (liveForward(f, now) && state.some((ended) => ended === undefined));
			const key = `${f.fwd}\0${f.from}\0${to}\0${f.text}`;
			if (go && !seen.has(key)) (seen.add(key), redeliveries.push({ fwd: f.fwd, from: f.from, to, text: f.text, at: f.at, ...(f.via ? { via: f.via } : {}) }));
		}
	}
	return { lives, redeliveries: redeliveries.slice(-MAX_FORWARDS), dropped };
}

/** The text a saved forward is sent again with: what happened, what to do, and the forward's own text, whose slips are read as the tower forwarded them. */
export const redeliveredText = (startedAt: number, r: Pick<Redelivery, "at" | "text">) =>
	`${NOTE} ${new Date(startedAt).toISOString()} and holds no state of these cars as a fact now. This is the tower's forward of ${new Date(r.at).toISOString()}, sent to you again: if you had set the state of a car of it, set its state again with train_car (received with the same train, or returned); a car you had not set yet, handle as a new slip.\n\n${r.text.startsWith(NOTE) ? r.text.slice(r.text.indexOf("\n\n") + 2) : r.text}`;
const NOTE = "sb: the sb server restarted at";

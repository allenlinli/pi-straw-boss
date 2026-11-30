import { carFileName, type CarFile, endOf, type NoticeRecord, slipsInText, type StateEntry, type StateNotice, validateCarFile, validateNoticeRecord } from "../train/cars.ts";
import { isCode, isName, isObject, isoTime, SHA_RE } from "../train/spec.ts";
import type { ForwardRecord, TrainRecord } from "./carbook.ts";
import type { SavedBook, SavedForward, SavedLife } from "./carstore.ts";

// What the car book keeps across a restart (todo #189): which of its records are saved, and which saved ones it takes back. Only live records are saved: a forward for as long as it counts, a car life until a day after it ended (its notices are
// sent and the train's land step reads them meanwhile) or a week after its last state, and a train for three days after its open or while a saved car rode it. At the load nothing is taken on the file's word: each record is checked again as the
// book checks it when it is made (carbook.ts), and dropped, with the reason, when it fails.
//   - A forward's slips are read again, with today's reader, from the text the tower's code forwarded; its stamp (the event id and the sender) must have the form the code writes. A forward with no slip is dropped.
//   - A train's remote, and each app's, is read again as a remote the server fetches from (`safeUrl`); one that is no longer is dropped with the others, and `landed` is then refused for that train as after a repeated open.
//   - A car life rests on the forward its slip came in, saved with it: the car must be that slip (app, tickets, branch, head), its coordinator the session that sent the slip to the tower, and its first state the integrator's, set after the forward
//     reached it. Each later state is checked against the open of the train it rode (the train's own session, a head of its manifest, a receipt by its integrator) or against the integrator that received it; a `dropped` still names an evidence file
//     that exists. A `landed` is held out until git finds its commit on the base's remote branch again (carbook.ts `restoreLanded`). A state that fails is dropped with every state after it, and a life whose first state fails is dropped whole.

/** How long a forward counts (carbook.ts), and how many are kept. */
export const FORWARD_KEEP_MS = 24 * 3600_000, MAX_FORWARDS = 512;
/** A life that ended is kept this long after its end; one that has not, this long after its last state; a train, this long after its open unless a kept life rode it. */
export const ENDED_KEEP_MS = 24 * 3600_000, LIVE_KEEP_MS = 7 * 24 * 3600_000, TRAIN_KEEP_MS = 3 * 24 * 3600_000;
/** The longest forward text taken back (a tower's forward carries the slips of a few cars). */
const MAX_TEXT = 256 * 1024;
/** How far after the load a saved moment may be, for a clock set back since: a later one would keep a record past its age. */
const SKEW_MS = 10 * 60_000;
const FWD_RE = /^[0-9a-f]{16}$/, SESSION_RE = /^[A-Za-z0-9_.:@-]{1,128}$/, BASE_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/, PAST_RE = /^#[1-9][0-9]{0,5}$/;
const text = (v: unknown, max: number): v is string => typeof v === "string" && v.trim() !== "" && v.length <= max && !/[\u0000-\u001f\u007f]/.test(v);
const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
const blankUser = (url: string) => url.replace(/\/\/[^/@\s'"]+@/g, "//***@").slice(0, 120);

/** One life of the book as the book holds it. */
export interface Life { project: string; key: string; file: CarFile; notice?: NoticeRecord; sent: ForwardRecord }
/** A saved `landed` held out of its life until git finds its commit again. */
export interface PendingLanded { project: string; key: string; head: string; app: string; label: string; code: string; entry: StateEntry; notice?: StateNotice }
export interface Dropped { what: string; why: string; forward?: true }
export interface Restored { forwards: ForwardRecord[]; trains: TrainRecord[]; lives: (Life & { truncated: boolean })[]; landed: PendingLanded[]; dropped: Dropped[] }
/** What the load checks with: the clock, the disk (a `dropped` evidence file), and the server's own reading of a remote (`safeUrl`). */
export interface KeepChecks { now: number; exists(path: string): boolean; url(url: string): string | undefined }

const ageOf = (at: string | number, now: number) => now - (typeof at === "number" ? at : Date.parse(at));
const lastAt = (file: CarFile) => file.states.at(-1)?.at;
/** Whether a life is still kept: ended a day ago at most, or changed a week ago at most. */
export function liveLife(file: CarFile, now: number): boolean {
	const ended = endOf(file), last = lastAt(file);
	if (ended && ageOf(ended.at, now) >= ENDED_KEEP_MS) return false;
	return last !== undefined && ageOf(last, now) < LIVE_KEEP_MS;
}
const liveForward = (f: { at: number }, now: number) => ageOf(f.at, now) < FORWARD_KEEP_MS;
const savedForward = (f: ForwardRecord): SavedForward => ({ fwd: f.fwd, from: f.from, to: [...f.to], text: f.text, at: f.at });
const receiptOf = (file: CarFile) => file.states.find((s) => s.state === "received");

/** The saved copy of the book's records: the live ones only (see the header). */
export function savedOf(now: number, forwards: readonly ForwardRecord[], trains: readonly TrainRecord[], lives: readonly Life[]): SavedBook {
	const cars = lives.filter((l) => liveLife(l.file, now)).map((l): SavedLife => ({ project: l.project, key: l.key, file: l.file, ...(l.notice ? { notice: l.notice } : {}), sent: savedForward(l.sent) }));
	const rode = new Set(cars.flatMap((l) => { const r = receiptOf(l.file); return r ? [`${l.project}/${String(r.train)}`] : []; }));
	return {
		v: 1, savedAt: new Date(now).toISOString(),
		forwards: forwards.filter((f) => liveForward(f, now)).slice(-MAX_FORWARDS).map(savedForward),
		trains: trains.filter((t) => ageOf(t.at, now) < TRAIN_KEEP_MS || rode.has(`${t.project}/${t.code}`)),
		cars,
	};
}

/** A saved forward as the book holds it, its slips read again from its text; or why it is not taken. */
function forwardFrom(x: unknown, now: number): ForwardRecord | string {
	if (!isObject(x)) return "it is no forward record";
	if (typeof x.fwd !== "string" || !FWD_RE.test(x.fwd)) return "its event id is not the 16 hex the tower's code stamps";
	if (typeof x.from !== "string" || !SESSION_RE.test(x.from)) return "its sender is not a session id as the tower's code stamps it";
	if (!Array.isArray(x.to) || !x.to.length || x.to.length > 20 || !x.to.every((t) => text(t, 128))) return "its recipients are not 1 to 20 session ids";
	if (typeof x.at !== "number" || !Number.isFinite(x.at) || x.at > now + SKEW_MS) return "its time is not a moment before the load";
	if (typeof x.text !== "string" || x.text.length > MAX_TEXT) return `its text is not a text of at most ${MAX_TEXT} characters`;
	const slips = slipsInText(x.text);
	if (!slips.length) return "it carries no car slip (read again from the text the tower forwarded)";
	return { fwd: x.fwd, from: x.from, to: [...(x.to as string[])], slips, text: x.text, at: x.at };
}

/** A saved train, with the remotes that are still ones the server fetches from; or why it is not taken. `note` says what of it was dropped. */
function trainFrom(x: unknown, c: KeepChecks): { train: TrainRecord; note?: string } | string {
	if (!isObject(x) || !isName(x.project) || !isCode(x.code)) return "it is no train record";
	if (!text(x.session, 128) || !text(x.pane, 64) || !text(x.integrator, 128)) return "it names no session, pane and integrator";
	if (!isoTime(x.at) || Date.parse(x.at) > c.now + SKEW_MS) return "its open is not a moment before the load";
	if (x.base !== undefined && !(typeof x.base === "string" && BASE_RE.test(x.base) && !x.base.includes(".."))) return "its base is not a branch name";
	if (!Array.isArray(x.heads) || x.heads.length > 64 || !x.heads.every((h) => SHA_RE.test(String(h)))) return "its heads are not up to 64 commits of 40 hex";
	const train: TrainRecord = { project: x.project, code: x.code, session: x.session, pane: x.pane, integrator: x.integrator, ...(x.base !== undefined ? { base: x.base as string } : {}), heads: [...new Set(x.heads as string[])], at: x.at };
	// The remotes go together: an app's own repository is never checked against the project's remote, so one that fails takes the others with it.
	const urls = isObject(x.appUrls) ? Object.entries(x.appUrls) : [], unsafe = (url: unknown) => typeof url !== "string" || c.url(url) !== url;
	const badApp = urls.find(([app, url]) => !isName(app) || (url !== null && unsafe(url)));
	let bad: string | undefined;
	if (x.url !== undefined && unsafe(x.url)) bad = `its remote ${blankUser(String(x.url))} is no remote the server fetches from`;
	else if (x.appUrls !== undefined && !isObject(x.appUrls)) bad = "its apps' remotes are not a list";
	else if (badApp) bad = `the remote of app ${badApp[0].slice(0, 64)} is no remote the server fetches from`;
	else if (x.apps !== undefined && !(Array.isArray(x.apps) && x.apps.every(isName))) bad = "its apps are not names";
	if (bad) return { train, note: `${bad}, so its remotes are dropped and landed is not checked for it` };
	return { train: { ...train, ...(typeof x.url === "string" ? { url: x.url } : {}), ...(x.appUrls !== undefined ? { appUrls: Object.fromEntries(urls) as Record<string, string | null> } : {}), ...(x.apps !== undefined ? { apps: [...(x.apps as string[])] } : {}) } };
}

/** The saved book's records the load takes back, each checked again (see the header); or why the file is refused whole. */
export function restoredOf(saved: unknown, c: KeepChecks): Restored | { refused: string } {
	if (!isObject(saved) || saved.v !== 1 || !Array.isArray(saved.forwards) || !Array.isArray(saved.trains) || !Array.isArray(saved.cars)) return { refused: "its content is not a car book of this version" };
	const dropped: Dropped[] = [];
	const forwards: ForwardRecord[] = [];
	for (const [i, x] of saved.forwards.entries()) {
		const f = forwardFrom(x, c.now);
		if (typeof f === "string") dropped.push({ what: `forward ${i + 1} (${isObject(x) ? String(x.fwd).slice(0, 16) : "?"})`, why: f, forward: true });
		else if (liveForward(f, c.now)) forwards.push(f);
	}
	const trains = new Map<string, TrainRecord>();
	for (const [i, x] of saved.trains.entries()) {
		const t = trainFrom(x, c), name = isObject(x) ? `train ${String(x.code).slice(0, 40)} of ${String(x.project).slice(0, 64)}` : `train ${i + 1}`;
		if (typeof t === "string") { dropped.push({ what: name, why: t }); continue; }
		const key = `${t.train.project}/${t.train.code}`;
		if (trains.has(key)) { dropped.push({ what: name, why: "the book holds it twice" }); continue; }
		if (t.note) dropped.push({ what: `the remotes of ${name}`, why: t.note });
		trains.set(key, t.train);
	}
	const lives: Restored["lives"] = [], landed: PendingLanded[] = [], keys = new Set<string>();
	for (const [i, x] of saved.cars.entries()) {
		const got = lifeFrom(x, c, trains);
		if (typeof got === "string") { dropped.push({ what: isObject(x) && isObject(x.file) && isObject(x.file.car) ? `car ${String((x.file.car.tickets as unknown[] | undefined)?.[0]).slice(0, 40)} (${String(x.project).slice(0, 64)}/${String(x.file.app).slice(0, 64)})` : `car ${i + 1}`, why: got }); continue; }
		const { life, cut, pending, noticeWrong } = got, label = `car ${life.file.car.tickets[0] ?? "?"} (${life.project}/${life.file.app})`;
		if (keys.has(`${life.project}\0${life.key}`)) { dropped.push({ what: label, why: "the book holds it twice" }); continue; }
		keys.add(`${life.project}\0${life.key}`);
		const whole = pending ? { ...life.file, states: [...life.file.states, pending.entry] } : life.file;
		if (!liveLife(whole, c.now)) continue;
		if (cut) dropped.push({ what: `${cut.state} of ${label}`, why: cut.why });
		if (noticeWrong) dropped.push({ what: `the notice record of ${label}`, why: `${noticeWrong}, so its notices are sent again` });
		lives.push({ ...life, truncated: cut !== undefined || noticeWrong !== undefined });
		if (pending) landed.push(pending);
	}
	// A train is kept three days after its open, and while a kept life rode it.
	const rode = new Set(lives.flatMap((l) => { const r = receiptOf(l.file); return r ? [`${l.project}/${String(r.train)}`] : []; }));
	return { forwards: forwards.slice(-MAX_FORWARDS), trains: [...trains.values()].filter((t) => ageOf(t.at, c.now) < TRAIN_KEEP_MS || rode.has(`${t.project}/${t.code}`)), lives, landed, dropped };
}

/** A saved life checked again: the life with the states that hold, the first state that failed and why, and a `landed` held for git; or why the life is not taken. */
function lifeFrom(x: unknown, c: KeepChecks, trains: ReadonlyMap<string, TrainRecord>): { life: Life; cut?: { state: string; why: string }; pending?: PendingLanded; noticeWrong?: string } | string {
	if (!isObject(x) || !isName(x.project) || typeof x.key !== "string") return "it is no car of the book";
	const bad = validateCarFile(x.file);
	if (bad.length) return bad.slice(0, 3).join("; ");
	const file = structuredClone(x.file) as unknown as CarFile, project = x.project, head = file.car.head;
	if (file.project !== project) return `its project is ${file.project}, not ${project}`;
	if (file.states.some((st) => Date.parse(st.at) > c.now + SKEW_MS)) return "a state of it is set after the load";
	const name = carFileName(file.app, head);
	if (x.key !== name && !(x.key.startsWith(name) && PAST_RE.test(x.key.slice(name.length)))) return `its key ${x.key.slice(0, 80)} is not the name of its car file`;
	const sent = forwardFrom(x.sent, c.now);
	if (typeof sent === "string") return `the forward its slip came in: ${sent}`;
	const slip = sent.slips.find((s) => s.head === head);
	if (!slip) return "the forward it is saved with carries no slip of its head";
	if (slip.over) return slip.over;
	if (slip.app !== file.app || !same(slip.tickets, file.car.tickets) || slip.branch !== file.car.branch) return "its app, tickets or branch differ from the slip the tower forwarded";
	if (sent.from !== file.coordinator) return `its coordinator ${file.coordinator} is not the session that sent its slip to the tower (${sent.from})`;
	const first = file.states[0];
	if (!first) return "it has no state";
	if (first.by.role !== "main" || (first.state !== "received" && first.state !== "returned")) return "its first state is not the integrator's receipt or return";
	if (!sent.to.includes(first.by.session)) return "the forward of its slip did not go to the integrator that set its first state";
	if (sent.at > Date.parse(first.at)) return "its first state was set before the forward of its slip";
	if (first.state === "received" && slip.coordinator !== sent.from) return `its slip names coordinator ${String(slip.coordinator).slice(0, 128)}, but ${sent.from} sent it`;
	// A notice record that does not hold is dropped alone: its states' notices are sent again.
	const wrong = x.notice === undefined ? [] : validateNoticeRecord(x.notice), noticeWrong = wrong.length ? wrong.slice(0, 3).join("; ") : undefined;
	const notice: NoticeRecord | undefined = x.notice === undefined ? undefined : noticeWrong ? { v: 1, states: {} } : (structuredClone(x.notice) as NoticeRecord);
	const life: Life = { project, key: x.key, file, ...(notice ? { notice } : {}), sent }, note = noticeWrong ? { noticeWrong } : {};
	for (let i = 1; i < file.states.length; i++) {
		const s = file.states[i]!, why = laterState(s, first, file, project, trains, c);
		if (why === "landed") {
			const pending: PendingLanded = { project, key: x.key, head, app: file.app, label: file.car.tickets[0] ?? head.slice(0, 12), code: String(first.train), entry: s, ...(notice?.states.landed ? { notice: notice.states.landed } : {}) };
			cut(life, i);
			return { life, pending, ...note };
		}
		if (why) { cut(life, i); return { life, cut: { state: s.state, why }, ...note }; }
	}
	return { life, ...note };
}

/** Cuts a life's states at `i`, and the notices of the states cut. */
function cut(life: Life, i: number): void {
	for (const s of life.file.states.slice(i)) if (life.notice) delete life.notice.states[s.state];
	life.file.states = life.file.states.slice(0, i);
}

/** Why a state after the receipt does not hold now, `"landed"` for a `landed` that holds but for git, or undefined. */
function laterState(s: StateEntry, receipt: StateEntry, file: CarFile, project: string, trains: ReadonlyMap<string, TrainRecord>, c: KeepChecks): string | undefined {
	const record = trains.get(`${project}/${String(receipt.train)}`);
	if (s.by.role === "train") {
		if (!record) return `it was set by train ${String(receipt.train).slice(0, 40)}, and the book holds no open of it`;
		if (record.session !== s.by.session) return `it was set by session ${s.by.session}, not the session train ${record.code} was opened for`;
		if (!record.heads.includes(file.car.head)) return `its head is not in the manifest of train ${record.code}`;
		if (receipt.by.session !== record.integrator) return `it was not received by the integrator train ${record.code} was opened for`;
	} else if (s.by.session !== receipt.by.session) return `it was set by ${s.by.session}, not the integrator that received the car`;
	if (s.state === "dropped" && !c.exists(String(s.evidence))) return `its evidence ${String(s.evidence).slice(0, 200)} is not a file that exists`;
	if (s.state === "landed") return record ? "landed" : `the book holds no open of train ${String(receipt.train).slice(0, 40)} to check its commit against`;
	return undefined;
}

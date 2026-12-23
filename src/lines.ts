import { mkdirSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { capDir, readDevice } from "./capacity.ts";
import { heavyLog, serverLives } from "./heavyslots.ts";
import { compareRank, type Edge, isTier, orderKey, type Tier } from "./priority.ts";
import type { Left } from "./procs/family.ts";
import { groupRuns } from "./procs/group.ts";
import type { Stamp } from "./server/awake.ts";
import { LOCK_NAME, lockDirOf, takeLock } from "./server/trainlock.ts";
import { beatWatch, HEARTBEAT_MS, hex, lookWatch, mtimeOf, pidAlive, type SlotLog, slotFiles, WAKE_ROW_MS } from "./slotfiles.ts";
import { startOf as realStartOf } from "./startof.ts";
import { heldTurns } from "./turnmark.ts";

// Resource lines (docs/specs/2026-12-23-baton.md): who uses a shared machine or database next. One folder per line, `<state dir>/locks/lines/<line>/`, beside the heavy-job slots and with their file steps,
// heartbeats and wake rule (slotfiles.ts): `<k>.lock` is a turn, `wait/<id>.json` a waiter, `line.json` the tower's width and pause, `history.json` the actual times. Unlike a heavy slot a turn is a promise
// that nobody else runs, so three things are stricter here:
// - A turn's number is never above the line's width, so the hard link itself lets only `width` in.
// - Every change of the line (a take, a hand-over, freeing the dead, taking a kept place back) is one step under the line's own lock (`step.lock`, trainlock.ts), so no look acts on what another has just changed.
// - A dead wrapper frees its turn only once its program is gone: the program's process group, the groups of what it started (`groups`, procs/family.ts), and the guard that ends them all. A holder is judged dead as a
//   heavy slot's is (its pid is gone, or its file is over 3 minutes old outside a wake); a holder wrongly judged so (it stood still) either still has its program, which keeps the turn, or has not started it, and
//   `starts` then refuses it.
// An entry whose process is gone before its program started (it waited in line, or for a heavy slot inside its turn) keeps its place for 15 minutes, is passed over meanwhile, and the same session's next `turn run`
// with the same key takes it back. An entry names its todo and never touches it.
// Fields this version does not know are kept when an entry moves on, and a lock it cannot read as an entry counts as held: a newer sb may share the folder.

/** The aging step of a line, in minutes (heavy slots: 10): turns run 10 to 45 minutes, so a `high` entry stands 30 minutes before a `normal` one that came at the same time, and `normal` 30 before `low`. */
export const LINE_STEP_MIN = 30;
export const KEEP_MS = 15 * 60_000, HISTORY_RUNS = 20, HISTORY_KEYS = 50;
const LOCK = /^([1-9]\d{0,3})\.lock$/, WAIT = /^[0-9a-f]{8,32}\.json$/, ID = /^[0-9a-f]{8,32}$/;

/** How long a run takes, in ms. */
export interface Est { low: number; high: number }
export type After = { at: number } | { entry: string };
export type End = "done" | "failed" | "cap" | "stopped" | "dead" | "dropped";
/** The process that leads (or led) a process group, and its start time where it could be read. */
export interface Leader { pid: number; started?: string }
/** What `turn run` asks for. */
export interface TurnRequest {
	what: string; /** Names a repeated job, for its history and its kept place. */ key: string; session: string; name?: string; est: Est; cap: number; after?: After;
	tier: Tier; /** Why it asks for the front. */ urgent?: string; /** A turn the boss started. */ boss?: true; /** The todo's uid and title; lines never write to it. */ todo?: string; title?: string; head: string;
	/** The heavy slot this command itself runs in, idle while it waits here. */ slot?: { k: number; id?: string };
}
export interface Entry extends TurnRequest {
	v: 1; id: string; line: string; kind: "command"; state: "waiting" | "held"; pid: number; queuedAt: number;
	/** When its process left the line; the place is kept for 15 minutes. */ left?: number;
	takenAt?: number; program?: Leader; /** The process that ends the program when the wrapper dies. */ guard?: Leader; /** The groups that what the program started leads, where they are not the program's own. */ groups?: Leader[];
	/** When the program started: elapsed time and the cap count from it. */ startedAt?: number; /** How the program ended, and after how long, while something it started still runs. */ end?: End; ran?: number;
	/** What that is, and when the turn passes on whether it runs or not (server/turncli.ts). */ behind?: Left[]; passBy?: number;
}
/** `gone`: its wrapper is dead and the program still runs. No `entry`: a lock this version cannot read. */
export interface Holder { k: number; entry?: Entry; gone?: true }
/** `kept`: its process is gone and its place stands. `unmet`: its `after` does not hold yet. Both let others pass. */
export interface Waiter { entry: Entry; kept?: true; unmet?: true }
export interface Pause { why: string; until?: number }
export interface LineLook { line: string; width: number; pause?: Pause; holders: Holder[]; /** In the order of the line. */ waiters: Waiter[] }
/** One ended run: what was said, and the awake time it took. */
export interface Past { id: string; key: string; what: string; session: string; est: Est; cap: number; end: End; ms: number; at: number; /** What the program left running when its turn passed on. */ behind?: Left[] }

export interface Turn {
	id: string; k: number; waitedMs: number;
	/** Refreshes the lock; the timer runs it every 30 s. */ beat(): void;
	/** Writes the program and its guard into the turn before it may start. `lost`: the turn went to another while this process stood still. Undefined, here and below: another process is in the line's step. */ starts(program: Leader, guard?: Leader): "ok" | "lost" | undefined;
	/** Keeps facts of the running program in the turn, for the looks of others once this process is gone. */ note(facts: Pick<Entry, "groups" | "end" | "ran" | "behind" | "passBy">): "ok" | "lost" | undefined;
	/** Passes the turn on, keeping the time it took and what the program left running. */ end(how: End, ms?: number, behind?: readonly Left[]): true | undefined;
	/** Gives the turn up before its program started; the place is kept. */ back(): true | undefined;
	/** Leaves the lock to what is left of the program: the next look frees the turn once that is gone. Until it is written, the turn would be kept as `dead`. `free`: nothing that is left holds it. */ leave(how: End, ms?: number, free?: boolean): true | undefined;
}
export interface Attempt { turn?: Turn; /** 1 for the next; the kept and the unmet are not counted. */ place: number; waiting: number; look: LineLook; /** Another process was in the line's step: look again at once. */ busy?: true; /** The computer just woke: no turn passes yet. */ wake?: true }
export interface Ticket { entry: Entry; /** Its earlier place was taken back. */ back: boolean; /** One look: takes the turn when it has come. */ try(): Attempt; /** Leaves the line; the place is kept. */ leave(): void }

export interface LineDeps {
	/** The folder of the lines. */ root: string; line: string;
	now?(): number; mono?(): number; pid?: number; alive?(pid: number): boolean; startOf?(pid: number): string | undefined;
	/** Whether a program is still there whose wrapper is dead. */ runs?(program: Leader): boolean;
	/** When the sb server wrote its last device row, and whether it lives: the wake rule. */ rowAt?(): number | undefined; writer?(): boolean;
	log?: SlotLog; heartbeatMs?: number;
}
export type Line = ReturnType<typeof openLine>;

/** The folder of the lines in the folder of the named locks. */
export const linesDirOf = (lockDir: string) => join(lockDir, "lines");
/** A line of a state folder, with the machine's clocks and processes. */
export const lineOf = (stateDir: string, line: string, env: NodeJS.ProcessEnv, now: () => number = Date.now): Line => {
	const log = heavyLog(stateDir, env);
	return openLine({ root: linesDirOf(lockDirOf(stateDir)), line, now, rowAt: () => readDevice(capDir(join(stateDir, "board")), now(), WAKE_ROW_MS)?.at, writer: () => serverLives(stateDir), log });
};

const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const str = (v: unknown): v is string => typeof v === "string" && v.length <= 1000;
const object = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isEst = (v: unknown): v is Est => object(v) && num(v.low) && num(v.high);
/** The fields this version works with; the rest is carried along. */
const isEntry = (b: unknown): b is Entry => object(b) && ID.test(String(b.id)) && b.kind === "command" && Number.isSafeInteger(b.pid) && (b.pid as number) > 0 && str(b.what) && str(b.key) && str(b.session) && isEst(b.est) && num(b.cap) && isTier(b.tier) && num(b.queuedAt);
const isPast = (b: unknown): b is Past => object(b) && str(b.id) && str(b.key) && str(b.what) && isEst(b.est) && num(b.cap) && num(b.ms) && num(b.at);
const condition = (e: Entry) => e.after as { at?: unknown; entry?: unknown } | undefined;
/** The entry this one waits for. */
const prerequisite = (e: Entry) => { const other = condition(e)?.entry; return str(other) ? other : undefined; };
/** All that keeps a dead wrapper's turn: its program and the groups below it. */
const programsOf = (e: Entry) => [e.program, ...(Array.isArray(e.groups) ? e.groups : [])].filter((p): p is Leader => object(p) && Number.isSafeInteger(p.pid) && (p.pid as number) > 1);
/** An entry as it waits: what only a turn has is gone. */
const waiting = ({ takenAt: _t, program: _p, guard: _g, groups: _gs, startedAt: _s, end: _e, ran: _r, behind: _b, passBy: _pb, ...e }: Entry, left: number): Entry => ({ ...e, state: "waiting", left });
/** The tier an entry stands at: a reason given with `--urgent` and the boss's own turn go to the front as an urgent todo does, by arrival among themselves. */
export const lineTier = (e: Pick<Entry, "tier" | "urgent" | "boss">): Tier => (e.urgent || e.boss ? "urgent" : e.tier);

/** The last runs a line keeps: 20 per key, of the 50 keys that ran last. */
export function trimPast(rows: readonly Past[]): Past[] {
	const seen = new Map<string, number>(), kept: Past[] = [];
	for (const row of [...rows].reverse()) {
		const n = seen.get(row.key) ?? 0;
		if (n >= HISTORY_RUNS || (n === 0 && seen.size >= HISTORY_KEYS)) continue;
		seen.set(row.key, n + 1);
		kept.push(row);
	}
	return kept.reverse();
}

export function openLine(d: LineDeps) {
	if (!LOCK_NAME.test(d.line)) throw new Error(`a line's name is 1 to 32 of a-z, 0-9 and -, not "${d.line}"`);
	const now = d.now ?? Date.now, mono = d.mono ?? (() => performance.now()), alive = d.alive ?? pidAlive, startOf = d.startOf ?? realStartOf, pid = d.pid ?? process.pid;
	const dir = join(d.root, d.line), waitDir = join(dir, "wait"), pastFile = join(dir, "history.json"), every = d.heartbeatMs ?? HEARTBEAT_MS;
	const { read, parse, list, touch, live, sweep, link, finished } = slotFiles(dir, now, alive), stamp = (): Stamp => ({ wall: now(), mono: mono() });
	const log: SlotLog = (event, facts) => d.log?.(event, { line: d.line, ...facts });
	const wakes = { dir, log, event: "turn-wake", ...(d.writer ? { writer: d.writer } : {}) };
	const runs = d.runs ?? ((p: Leader) => {
		if (process.platform === "win32") return pidAlive(p.pid);
		if (!groupRuns(p.pid)) return false;
		const started = p.started === undefined ? undefined : startOf(p.pid); // the group's id is another process's by now when that one started at another time
		return started === undefined || started === p.started;
	});
	const publish = (file: string, folder: string, name: string, value: unknown) => finished(folder, name, JSON.stringify(value), (temp) => renameSync(temp, file));
	const remove = (file: string) => { try { unlinkSync(file); } catch { /* gone */ } };

	let mine: string | undefined; // this process's start time, read once: the step's lock tells a reused pid by it
	/** Runs `change` while no other process changes this line; undefined when one is at it now. Everything in it is a few file calls. */
	function step<T>(change: () => T): { done: T } | undefined {
		mine ??= startOf(process.pid);
		const lock = takeLock(dir, "step", { train: d.line, step: 0, pid: process.pid, ...(mine ? { started: mine } : {}) }, { startOf, alive: pidAlive });
		if (!lock.ok) return undefined;
		try { return { done: change() }; } finally { lock.release(); }
	}

	interface Dead { k: number; entry?: Entry; at: number }
	/** What a line's folder holds, unordered: its turns, the dead ones among them, the waiters, and the files of the places kept long enough. In a wake nobody is judged by a file's age. */
	function scan(folder: string, wake = false) {
		const pass = wake ? "wake" : "read", waiters: Waiter[] = [], holders: Holder[] = [], dead: Dead[] = [], expired: string[] = [], waits = join(folder, "wait");
		// The waiters first: a waiter that took its turn made its lock before it removed its waiter's file, so no look misses it in both.
		for (const name of list(waits)) {
			const file = join(waits, name), at = mtimeOf(file);
			if (at === undefined || !WAIT.test(name)) continue;
			const entry = parse(read(file)), kept = wake || now() - at <= KEEP_MS;
			if (!isEntry(entry) || `${entry.id}.json` !== name) { if (entry === undefined && !kept) expired.push(file); continue; } // another version's entry is left alone
			if (entry.left === undefined && live(entry.pid, file, pass)) waiters.push({ entry });
			else if (kept) waiters.push({ entry, kept: true });
			else expired.push(file);
		}
		for (const name of list(folder)) {
			const m = LOCK.exec(name), file = join(folder, name), at = m ? mtimeOf(file) : undefined;
			if (!m || at === undefined) continue;
			const k = Number(m[1]), entry = parse(read(file));
			if (!isEntry(entry)) (entry !== undefined || now() - at <= KEEP_MS ? holders : dead).push({ k, at }); // a newer version's turn is held for as long as its file is there
			else if (live(entry.pid, file, pass)) holders.push({ k, entry });
			else if ((!(num(entry.passBy) && now() >= entry.passBy) && programsOf(entry).some(runs)) || (object(entry.guard) && !alive(entry.pid) && runs(entry.guard))) holders.push({ k, entry, gone: true }); // a guard watches a wrapper that merely stood still for as long as that lives
			else dead.push({ k, entry, at });
		}
		return { waiters, holders: holders.map(({ k, entry, gone }): Holder => ({ k, ...(entry ? { entry } : {}), ...(gone ? { gone } : {}) })).sort((a, b) => a.k - b.k), dead, expired };
	}
	/** Whether an entry of any line of this computer still waits, keeps its place, or runs. */
	const stands = (id: string) => list(d.root).some((name) => LOCK_NAME.test(name) && ((s) => s.waiters.some((w) => w.entry.id === id) || s.holders.some((h) => h.entry?.id === id))(scan(join(d.root, name))));

	function config(): { width: number; pause?: Pause } {
		const c = parse(read(join(dir, "line.json"))), p = object(c) && object(c.pause) ? c.pause : undefined;
		const width = object(c) && Number.isSafeInteger(c.width) && (c.width as number) >= 1 && (c.width as number) <= 64 ? (c.width as number) : 1;
		const until = typeof p?.until === "string" ? Date.parse(p.until) : p?.until, ends = num(until) ? until : undefined;
		return { width, ...(p && !(ends !== undefined && ends <= now()) ? { pause: { why: str(p.why) ? p.why : "", ...(ends !== undefined ? { until: ends } : {}) } } : {}) };
	}
	/** The waiters in the line's order, with who is passed over. A prerequisite takes the place of what waits on it (`orderKey`'s inheritance). */
	function ordered(waiters: Waiter[]): Waiter[] {
		const by = new Map(waiters.map((w) => [w.entry.id, w])), edges = waiters.flatMap(({ entry: e }): Edge[] => { const other = prerequisite(e); return other === undefined ? [] : [[e.id, other]]; });
		const { ranks } = orderKey(waiters.map(({ entry: e }) => ({ id: e.id, queuedAt: e.queuedAt, tier: lineTier(e) })), edges, LINE_STEP_MIN);
		const unmet = (e: Entry) => {
			const other = prerequisite(e), { at } = condition(e) ?? {};
			return other !== undefined ? (by.has(other) ? ranks.get(e.id)!.blocked : stands(other)) : Boolean(e.after) && !(num(at) && at <= now()); // a condition this version does not know holds the entry back
		};
		return [...ranks.values()].sort(compareRank).map(({ id }) => ((w) => (unmet(w.entry) ? { ...w, unmet: true as const } : w))(by.get(id)!));
	}
	const lookOf = (s: ReturnType<typeof scan>): LineLook => ({ line: d.line, ...config(), holders: s.holders, waiters: ordered(s.waiters) });
	/** Where `id` stands in a look, and whether its turn has come. */
	function judge(look: LineLook, id: string) {
		const able = look.waiters.filter((w) => !w.kept && !w.unmet), at = able.findIndex((w) => w.entry.id === id);
		const before = look.waiters.slice(0, Math.max(0, look.waiters.findIndex((w) => w.entry.id === id))).filter((w) => !w.kept && !w.unmet).length;
		return { place: before + 1, waiting: Math.max(before + 1, look.waiters.filter((w) => !w.kept).length), come: at >= 0 && !look.pause && at < look.width - look.holders.length };
	}

	const past = (): Past[] => ((h) => (object(h) && Array.isArray(h.ran) ? h.ran.filter(isPast) : []))(parse(read(pastFile)));
	/** Keeps a run's time; a run already there (its turn was freed as dead while it stood still) gets its own word. Only inside the step. */
	function keep(e: Entry, end: End, ms: number, behind: readonly Left[] = []) {
		try {
			const rows = trimPast([...past().filter((r) => r.id !== e.id), { id: e.id, key: e.key, what: e.what, session: e.session, est: e.est, cap: e.cap, end, ms: Math.max(0, Math.round(ms)), at: now(), ...(behind.length ? { behind: [...behind] } : {}) }]);
			publish(pastFile, dir, "history", { v: 1, ran: rows });
		} catch { /* a time that cannot be kept holds no turn */ }
	}
	const waitFile = (id: string) => join(waitDir, `${id}.json`);
	/** Puts an entry back in its place, kept from now. Its waiter's file is there before its lock goes, so no look misses it in both. */
	const putBack = (e: Entry) => { mkdirSync(waitDir, { recursive: true, mode: 0o700 }); publish(waitFile(e.id), waitDir, e.id, waiting(e, now())); };
	/** Puts the entries back whose process is gone (not one that stood still: it comes back by itself) and whose program never started. Only inside the step. */
	function unstarted(dead: readonly Dead[]) {
		for (const { k, entry: e } of dead) if (e && !e.program && !alive(e.pid)) try { putBack(e); remove(join(dir, `${k}.lock`)); log("turn-back", { id: e.id, slot: k, pid: e.pid, why: "gone" }); } catch { /* it is freed below, or at the next look */ }
	}
	/** Frees the dead turns and the places kept long enough, and clears a crashed writer's leftovers. Only inside the step, outside a wake. */
	function clear(s: ReturnType<typeof scan>) {
		unstarted(s.dead);
		for (const { k, entry: e, at } of s.dead) {
			if (!existsNow(join(dir, `${k}.lock`))) continue;
			if (e?.startedAt !== undefined) keep(e, e.end ?? "dead", e.ran ?? at - e.startedAt); // to its last heartbeat
			remove(join(dir, `${k}.lock`));
			log("turn-freed", { id: e?.id, slot: k, pid: e?.pid, end: e?.end ?? "dead", why: !e ? "unreadable" : alive(e.pid) ? "stale" : "gone" });
		}
		for (const file of s.expired) remove(file);
		for (const folder of [dir, waitDir]) for (const name of list(folder)) if (name.endsWith(".tmp")) sweep(join(folder, name));
	}

	function hold(k: number, first: Entry, waitedAwake: number): Turn {
		const file = join(dir, `${k}.lock`), took = now(), beats = beatWatch(wakes, every, stamp(), { id: first.id, slot: k });
		let body = first, over = false, lost = false;
		const current = () => { const e = parse(read(file)); return isEntry(e) && e.id === first.id ? e : undefined; };
		const beat = () => {
			if (over) return;
			beats.beat(stamp());
			if (current()) try { return touch(file); } catch { /* the next beat tries again */ }
			// Taken over while this process stood still, or removed by hand: back at once when nobody has it.
			const again = step(() => (existsNow(file) ? false : finished(dir, first.id, JSON.stringify(body), (temp) => link(temp, k))));
			if (again && lost !== !again.done) (lost = !again.done), log(lost ? "turn-lost" : "turn-retaken", { id: first.id, slot: k });
		};
		const timer = setInterval(() => { try { beat(); } catch { /* the next beat tries again */ } }, every);
		timer.unref?.();
		const stop = () => { over = true; clearInterval(timer); };
		/** Rewrites the turn's file with `over`, inside the step: by then another may have it, and its file is never touched. */
		const change = (over: Partial<Entry>) => step((): "ok" | "lost" => {
			const e = current();
			if (!e) return "lost";
			publish(file, dir, first.id, (body = { ...e, ...over }));
			return "ok";
		})?.done;
		log("turn-taken", { id: first.id, slot: k, tier: lineTier(first), waitedMs: took - first.queuedAt, awakeMs: Math.round(waitedAwake) });
		return {
			id: first.id, k, waitedMs: took - first.queuedAt, beat,
			starts(program, guard) {
				const done = change({ program, ...(guard ? { guard } : {}), startedAt: now() });
				if (done === "lost") (stop(), log("turn-lost", { id: first.id, slot: k }));
				return done;
			},
			note: change,
			end(how, ms, behind) {
				const s = step(() => {
					if (ms !== undefined) keep(body, how, ms, behind);
					if (current()) remove(file);
				});
				if (!s) return undefined;
				stop();
				log("turn-ended", { id: first.id, slot: k, end: how, ...(ms !== undefined ? { ranMs: Math.round(ms), lowMs: body.est.low, highMs: body.est.high, capMs: body.cap } : {}) });
				return true;
			},
			back() {
				const s = step(() => {
					const e = current();
					putBack(e ?? body);
					if (e) remove(file);
				});
				if (!s) return undefined;
				stop();
				log("turn-back", { id: first.id, slot: k });
				return true;
			},
			leave(how, ms, free) {
				stop();
				if (!change({ end: how, ...(ms !== undefined ? { ran: Math.round(ms) } : {}), ...(free ? { passBy: now() } : {}) })) return undefined;
				log("turn-left", { id: first.id, slot: k, end: how });
				return true;
			},
		};
	}

	/** Enters the line, taking back the place the same session kept for the same key. Undefined: another process is in the line's step. */
	function enter(req: TurnRequest): Ticket | undefined {
		mkdirSync(waitDir, { recursive: true, mode: 0o700 });
		const entered = step(() => {
			unstarted(scan(dir).dead);
			// Only a place whose process is gone: one that merely stood still comes back by itself.
			const old = scan(dir).waiters.filter(({ entry: e }) => e.session === req.session && e.key === req.key && (e.left !== undefined || !alive(e.pid))).sort((a, b) => a.entry.queuedAt - b.entry.queuedAt)[0]?.entry;
			const { after: _a, urgent: _u, boss: _b, todo: _t, title: _ti, slot: _s, left: _l, name: _n, ...place } = old ?? ({} as Partial<Entry>);
			const entry: Entry = { ...place, v: 1, id: old?.id ?? hex(4), line: d.line, kind: "command", ...req, state: "waiting", pid, queuedAt: old?.queuedAt ?? now() };
			publish(waitFile(entry.id), waitDir, entry.id, entry);
			return { entry, back: Boolean(old) };
		})?.done;
		if (!entered) return undefined;
		const { entry, back } = entered, { id } = entry, file = waitFile(id), looks = lookWatch(wakes, id);
		log(back ? "turn-back" : "turn-joined", { id, tier: lineTier(entry), key: entry.key, lowMs: entry.est.low, highMs: entry.est.high, capMs: entry.cap });
		return {
			entry, back,
			try(): Attempt {
				const wake = looks.waking(stamp(), d.rowAt?.());
				try { touch(file); } catch { (mkdirSync(waitDir, { recursive: true, mode: 0o700 }), publish(file, waitDir, id, entry)); } // removed, or this turn was lost: its place stands
				const look = lookOf(scan(dir, wake)), { come, ...at } = judge(look, id);
				if (wake || !come) return { ...at, look, ...(wake ? { wake } : {}) };
				const took = step((): Turn | undefined => {
					const s = scan(dir), sure = lookOf(s);
					if (!judge(sure, id).come) return undefined;
					clear(s);
					const disk = parse(read(file)), body: Entry = { ...(isEntry(disk) && disk.id === id ? disk : entry), state: "held", pid, takenAt: now() };
					const k = finished(dir, id, JSON.stringify(body), (temp) => { for (let n = 1; n <= sure.width; n++) if (link(temp, n)) return n; return undefined; });
					if (k === undefined) return undefined;
					remove(file);
					return hold(k, body, looks.awake());
				});
				return { ...at, look, ...(!took ? { busy: true as const } : took.done ? { turn: took.done } : {}) };
			},
			leave() {
				const e = parse(read(file));
				if (isEntry(e) && e.id === id && e.pid === pid) try { publish(file, waitDir, id, { ...e, left: now() }); } catch { /* its pid is gone soon */ }
				log("turn-parted", { id });
			},
		};
	}

	return {
		name: d.line, enter, past,
		/** What the line holds now, read only. */
		look: (): LineLook => lookOf(scan(dir)),
		stands,
	};
}
const existsNow = (file: string) => mtimeOf(file) !== undefined;

/** The grace a wrapper gives its program between SIGTERM and SIGKILL: half inside a turn that stands, so it has ended its program before that turn's own grace ends the wrapper. */
export function graceOf(stateDir: string, env: NodeJS.ProcessEnv, ms: number): number {
	const stands = (held: string) => { const [line = "", id] = held.split(":"); try { return lineOf(stateDir, line, env).look().holders.some((h) => h.entry?.id === id); } catch { return false; } };
	return heldTurns(env).some(stands) ? ms / 2 : ms;
}
/** The lines of a state folder, by name. */
export const lineNames = (stateDir: string): string[] => slotFiles("", Date.now, pidAlive).list(linesDirOf(lockDirOf(stateDir))).filter((n) => LOCK_NAME.test(n)).sort();

import { createHash, randomBytes } from "node:crypto";
import { closeSync, futimesSync, linkSync, mkdirSync, openSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { clean } from "./boardtext.ts";
import { free, MAX_BYTES, read, remove, sweep } from "./heavy/registry.ts";
import { HEARTBEAT_MS, heavyDirOf, type HeavyLog, type HeavyRequest, lookInWake, pidAlive, STALE_MS, stateReadings, WAKE_MS, WAKE_ROW_MS } from "./heavyslots.ts";
import { lockDirOf } from "./server/trainlock.ts";

// pi-todo-ledger CONTRACT.md, todo:attempt v1. Only the joiner needs its launch receipts; neither they nor the original input go to disk.
type ParentItem = { uid: string; own: false; parentFile: string };
type Item = { uid: string; own: true } | ParentItem;
interface Check {
	v: 1; session: string; sessionFile?: string; toolCallId: string; tool: "bash" | "MonitorCreate";
	checkout: string; head: string; core: string; serves: Item[];
}
interface Attempt extends Check { command: string; serves: ({ uid: string; own: true; children: string[] } | ParentItem)[] }
interface Owner extends Check { key: string; pid: number; name: string; label: string; since: string; token: string }
interface Refusal { block: true; reason: string }
export type Reservation = Refusal | { block: false; release(): void };

const object = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): v is string => typeof v === "string" && !!v.trim() && !v.includes("\0");
const path = (v: unknown): v is string => text(v) && isAbsolute(v);
function check(v: unknown): v is Check {
	return object(v) && v.v === 1 && text(v.session) && (v.sessionFile === undefined || path(v.sessionFile)) && text(v.toolCallId) && (v.tool === "bash" || v.tool === "MonitorCreate") &&
		path(v.checkout) && text(v.head) && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(v.head) && text(v.core) && Array.isArray(v.serves) && v.serves.length > 0 &&
		v.serves.every(s => object(s) && text(s.uid) && /^t_[a-z2-7]{10}$/.test(s.uid) && (s.own === true || (s.own === false && path(s.parentFile))));
}
export function attemptOf(v: unknown): Attempt | undefined {
	if (!check(v) || !("command" in v) || !text(v.command)) return;
	// The ledger strips even < and <> from core. Stdin can be the program itself (make -f -); do not claim or join on a possible input redirect.
	if (v.command.includes("<") || /(?:^|\s)0+>/.test(v.command)) return;
	if (v.serves.every(s => !s.own || ("children" in s && Array.isArray(s.children) && s.children.every(path)))) return v as Attempt;
}
const keyOf = ({ checkout, head, core }: Check) => createHash("sha256").update(`${checkout}\0${head}\0${core}`).digest("hex").slice(0, 32);
function snapshot(o: Owner): Owner {
	const { key, token, pid, session, sessionFile, toolCallId, tool, name, label, checkout, head, core, since } = o;
	const serves = o.serves.map((s): Item => s.own ? { uid: s.uid, own: true } : { uid: s.uid, own: false, parentFile: s.parentFile });
	return { v: 1, key, token, pid, session, sessionFile, toolCallId, tool, name, label, checkout, head, core, serves, since };
}
function ownerOf(raw: string): Owner | undefined {
	let v: Partial<Owner> | null;
	try { v = JSON.parse(raw); } catch { return; }
	if (text(v?.key) && typeof v.pid === "number" && Number.isSafeInteger(v.pid) && v.pid > 0 && text(v.token) && typeof v.name === "string" && typeof v.label === "string" && text(v.since) && Number.isFinite(Date.parse(v.since)) && check(v)) return v as Owner;
}
/** Sweeping unrelated keys requires the exact format this writer publishes, not just a readable record. */
function identify(raw: string): Owner | undefined {
	const row = ownerOf(raw);
	if (row && /^[a-f0-9]{24}$/.test(row.token) && row.key === keyOf(row) && new Date(row.since).toISOString() === row.since && JSON.stringify(snapshot(row)) === raw) return row;
}

/** A refusal suppresses the whole call. Across sessions, every item needs its own receipt for this child. */
function covers(owner: Owner, joiner: Attempt): boolean {
	return joiner.serves.every(j => owner.serves.some(o => {
		if (j.uid !== o.uid) return false;
		if (owner.session === joiner.session) return !owner.sessionFile || !joiner.sessionFile || owner.sessionFile === joiner.sessionFile;
		return j.own && !o.own && joiner.sessionFile === o.parentFile && owner.sessionFile && j.children.includes(owner.sessionFile);
	}));
}

const nonce = () => randomBytes(12).toString("hex");

/** Keep the descriptor of the linked inode, so even a late timer cannot refresh a replacement's lease. */
function hold(file: string, raw: string, fd: number, beat: () => void): Reservation {
	const timer = setInterval(() => { try { beat(); } catch { /* expires without a beat */ } }, HEARTBEAT_MS);
	timer.unref?.();
	let released = false;
	return { block: false, release() {
		if (released) return;
		released = true;
		clearInterval(timer);
		closeSync(fd);
		free(file, raw);
	} };
}

/** An unrelated generation keeps its public name. Remember independent checks only in this guard,
 * through the same lease lifecycle, so a batch sibling cannot run them again even after that name clears. */
export function reservations(stateDir: string, now: () => number, log: HeavyLog) {
	const local = new Set<Owner>();
	return (a: Attempt, req: HeavyRequest) => reserve(stateDir, a, req, now, log, local);
}

function reserve(stateDir: string, a: Attempt, req: HeavyRequest, now: () => number, log: HeavyLog, local: Set<Owner>): Reservation | { retry: Refusal } | undefined {
	const dir = heavyDirOf(lockDirOf(stateDir)), folder = join(dir, "inflight");
	const { session, toolCallId, checkout, head, core } = a, key = keyOf(a), at = now();
	const token = nonce(), file = join(folder, `${key}.json`), temp = join(folder, `.${token}.tmp`);
	const candidate = snapshot({ ...a, key, token, pid: process.pid, name: req.name, label: req.label, since: new Date(at).toISOString() });
	const raw = JSON.stringify(candidate);
	if (Buffer.byteLength(raw) > MAX_BYTES || !process.getBuiltinModule?.("node:sqlite")) return;
	const same = (o: Owner) => o.key === key && o.checkout === checkout && o.head === head && o.core === core;
	const ids = [...new Set(a.serves.map(s => s.uid))], todos = `${ids.length === 1 ? "todo" : "todos"} ${ids.join(", ")}`;
	function joined(owner: Owner): Refusal {
		const relation = session === owner.session ? "same session" : `child launched on ${todos}`;
		const since = new Date(owner.since).toTimeString().slice(0, 5);
		log("heavy-joined", { key, owner: owner.session, joiner: session, call: owner.toolCallId, join: toolCallId });
		return { block: true, reason: `sb: not run: ${clean(owner.name || owner.label, 80)} (${relation}, session ${clean(owner.session, 8)}) has been running this check since ${since} on ${head.slice(0, 7)} in ${clean(checkout, 1024)} (call ${clean(owner.toolCallId, 200)}). Its witnessed run counts for ${todos} once it passes; wait for it to end. If any item still lacks this check after that run ends, run it again.` };
	}
	function independent(): Reservation {
		local.add(candidate);
		return { block: false, release() { local.delete(candidate); } };
	}
	let fd: number | undefined, held = false;
	try {
		for (const owner of local) if (owner.session === session && same(owner) && covers(owner, a)) return joined(owner);
		mkdirSync(folder, { recursive: true, mode: 0o700 });
		sweep(folder, `${key}.json`, at - STALE_MS, identify);
		fd = openSync(temp, "wx", 0o600);
		writeFileSync(fd, raw);
		const beat = () => { const at = now() / 1000; futimesSync(fd!, at, at); };
		beat();
		for (let i = 0; i < 4; i++) {
			try {
				linkSync(temp, file);
				held = true;
				return hold(file, raw, fd, beat);
			} catch (e) { if ((e as NodeJS.ErrnoException).code !== "EEXIST") return; }
			let seen;
			try { seen = read(file); } catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") continue; return; }
			if (!seen) return;
			const row = ownerOf(seen.raw), wall = now(), age = wall - seen.at;
			const owner = row && same(row) ? row : undefined;
			const eligible = owner && covers(owner, a);
			if (!owner || !pidAlive(owner.pid) || age < -WAKE_MS || (age > STALE_MS && !waking(dir, stateDir, wall, key, log))) {
				if (free(file, seen.raw, seen.at) === "busy") {
					if (!eligible) return independent();
					return { retry: { block: true, reason: `sb: not run: the previous reservation for ${todos} on ${head.slice(0, 7)} is being removed. No result; retry this check.` } };
				}
				continue;
			}
			return eligible ? joined(owner) : independent();
		}
	} catch { /* the registry is optional, never a source of proof */ }
	finally {
		if (fd !== undefined) { if (!held) closeSync(fd); remove(temp); }
	}
}

function waking(dir: string, stateDir: string, wall: number, key: string, log: HeavyLog) {
	const reads = stateReadings(stateDir, () => wall);
	return lookInWake({ dir, log, writer: reads.writer }, wall, reads.slots(WAKE_ROW_MS).rowAt, key);
}

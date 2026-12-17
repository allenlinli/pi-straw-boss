import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, futimesSync, linkSync, mkdirSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";
import { clean } from "./boardtext.ts";
import { HEARTBEAT_MS, heavyDirOf, type HeavyLog, type HeavyRequest, inWake, pidAlive, STALE_MS, stateReadings, WAKE_MS, WAKE_ROW_MS, wakeMark } from "./heavyslots.ts";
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
function ownerOf(raw: string, key: string): Owner | undefined {
	let v: Partial<Owner> | null;
	try { v = JSON.parse(raw); } catch { return; }
	if (v?.key === key && typeof v.pid === "number" && Number.isSafeInteger(v.pid) && v.pid > 0 && text(v.token) && typeof v.name === "string" && typeof v.label === "string" && text(v.since) && Number.isFinite(Date.parse(v.since)) && check(v)) return v as Owner;
}

/** The only direction across sessions is from the child that owns the run to the parent that launched it on this item. */
function sharedItem(owner: Owner, joiner: Attempt): string | undefined {
	for (const j of joiner.serves) for (const o of owner.serves) {
		if (j.uid !== o.uid) continue;
		if (owner.session === joiner.session) {
			if (!owner.sessionFile || !joiner.sessionFile || owner.sessionFile === joiner.sessionFile) return j.uid;
		} else if (j.own && !o.own && joiner.sessionFile === o.parentFile && owner.sessionFile && j.children.includes(owner.sessionFile)) return j.uid;
	}
}

const nonce = () => randomBytes(12).toString("hex");
const remove = (file: string) => { try { unlinkSync(file); } catch { /* gone */ } };
const MAX_BYTES = 1024 * 1024;
function read(file: string) {
	let fd: number | undefined;
	try {
		fd = openSync(file, process.platform === "win32" ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
		const info = fstatSync(fd);
		if (!info.isFile() || info.size > MAX_BYTES || (process.getuid && info.uid !== process.getuid())) return;
		return { raw: readFileSync(fd, "utf8"), at: info.mtimeMs };
	} finally { if (fd !== undefined) closeSync(fd); }
}
/** Serialize the re-read and unlink with SQLite's OS writer lock. No rows, writes or waits: only an open
 * transaction can exclude another remover, never a leftover file or a recycled pid. A paused remover keeps
 * the lock; a dead one cannot. Retire the lock file only after this nonce is gone from the public name. */
function free(file: string, raw: string, staleAt?: number): "busy" | undefined {
	const marker = join(dirname(file), createHash("sha256").update(raw).digest("hex").slice(0, 32) + ".db");
	try {
		if (read(file)?.raw !== raw) return;
		const { DatabaseSync } = process.getBuiltinModule("node:sqlite"), lock = new DatabaseSync(marker);
		let retired = false;
		try {
			lock.exec("BEGIN IMMEDIATE");
			const current = read(file);
			if (!current || (current.raw === raw && staleAt !== undefined && current.at !== staleAt)) return;
			if (current.raw === raw) unlinkSync(file);
			retired = true;
		} catch (e) {
			if ((e as { errcode?: number }).errcode === 5) return "busy"; // SQLITE_BUSY
			if ((e as NodeJS.ErrnoException).code === "ENOENT") retired = true;
		} finally { lock.close(); if (retired) remove(marker); }
	} catch { /* already gone, or unavailable */ }
}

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

/** A refusal is not a tool result. Incompatible requests and unreadable tables proceed independently, without taking over a live claim. */
export function reserve(stateDir: string, a: Attempt, req: HeavyRequest, now: () => number, log: HeavyLog): Reservation | { retry: Refusal } | undefined {
	const dir = heavyDirOf(lockDirOf(stateDir)), folder = join(dir, "inflight");
	const { session, sessionFile, toolCallId, tool, checkout, head, core } = a;
	const key = createHash("sha256").update(`${checkout}\0${head}\0${core}`).digest("hex").slice(0, 32);
	const token = nonce(), file = join(folder, `${key}.json`), temp = join(folder, `.${token}.tmp`);
	const serves = a.serves.map((s): Item => s.own ? { uid: s.uid, own: true } : { uid: s.uid, own: false, parentFile: s.parentFile });
	const raw = JSON.stringify({ v: 1, key, token, pid: process.pid, session, sessionFile, toolCallId, tool, name: req.name, label: req.label, checkout, head, core, serves, since: new Date(now()).toISOString() } satisfies Owner);
	if (Buffer.byteLength(raw) > MAX_BYTES || !process.getBuiltinModule?.("node:sqlite")) return;
	let fd: number | undefined, held = false;
	try {
		mkdirSync(folder, { recursive: true, mode: 0o700 });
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
			const row = ownerOf(seen.raw, key), wall = now(), age = wall - seen.at;
			const owner = row && row.checkout === checkout && row.head === head && row.core === core ? row : undefined;
			const uid = owner && sharedItem(owner, a);
			if (!owner || !pidAlive(owner.pid) || age < -WAKE_MS || (age > STALE_MS && !waking(dir, stateDir, wall))) {
				if (free(file, seen.raw, seen.at) === "busy") {
					if (!uid) return;
					return { retry: { block: true, reason: `sb: not run: the previous reservation for todo ${uid} on ${head.slice(0, 7)} is being removed. No result; retry this check.` } };
				}
				continue;
			}
			if (!uid) return;
			const relation = session === owner.session ? "same session" : `child launched on todo ${uid}`;
			const since = new Date(owner.since).toTimeString().slice(0, 5);
			log("heavy-joined", { key, owner: owner.session, joiner: session, call: owner.toolCallId, join: toolCallId });
			return { block: true, reason: `sb: not run: ${clean(owner.name || owner.label, 80)} (${relation}, session ${clean(owner.session, 8)}) has been running this check since ${since} on ${head.slice(0, 7)} in ${clean(checkout, 1024)} (call ${clean(owner.toolCallId, 200)}). Its witnessed run counts for todo ${uid} once it passes; wait for it to end. If the todo still lacks this check after that run ends, run it again.` };
		}
	} catch { /* the registry is optional, never a source of proof */ }
	finally {
		if (fd !== undefined) { if (!held) closeSync(fd); remove(temp); }
	}
}

function waking(dir: string, stateDir: string, wall: number) {
	const mark = wakeMark(dir, wall);
	if (mark === undefined) return false;
	const reads = stateReadings(stateDir, () => wall);
	return inWake(wall, mark, reads.slots(WAKE_ROW_MS).rowAt, reads.writer);
}

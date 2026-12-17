import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, type Stats, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";

export const remove = (file: string) => { try { unlinkSync(file); } catch { /* gone */ } };
export const MAX_BYTES = 1024 * 1024;
export function read(file: string) {
	let fd: number | undefined;
	try {
		fd = openSync(file, process.platform === "win32" ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
		const info = fstatSync(fd);
		if (!info.isFile() || info.size > MAX_BYTES || (process.getuid && info.uid !== process.getuid())) return;
		return { raw: readFileSync(fd, "utf8"), at: info.mtimeMs, info };
	} finally { if (fd !== undefined) closeSync(fd); }
}
/** Serialize the re-read and unlink with SQLite's OS writer lock. No rows, writes or waits: only an open
 * transaction can exclude another remover, never a leftover file or a recycled pid. A paused remover keeps
 * the lock; a dead one cannot. Retire the lock file only after this nonce is gone from the public name. */
export function free(file: string, raw: string, staleAt?: number, confirm?: (info: Stats) => boolean): "busy" | undefined {
	const marker = join(dirname(file), createHash("sha256").update(raw).digest("hex").slice(0, 32) + ".db");
	try {
		if (read(file)?.raw !== raw || (confirm && !safeMarker(marker))) return;
		const { DatabaseSync } = process.getBuiltinModule("node:sqlite"), lock = new DatabaseSync(marker);
		let retired = false;
		try {
			lock.exec("BEGIN IMMEDIATE");
			const current = read(file);
			if (!current || (current.raw === raw && staleAt !== undefined && current.at !== staleAt)) return;
			if (current.raw === raw) {
				if (confirm && !confirm(current.info)) return;
				unlinkSync(file);
			}
			retired = true;
		} catch (e) {
			if ((e as { errcode?: number }).errcode === 5) return "busy"; // SQLITE_BUSY
			if ((e as NodeJS.ErrnoException).code === "ENOENT") retired = true;
		} finally { lock.close(); if (retired) remove(marker); }
	} catch { /* already gone, or unavailable */ }
}

interface Generation { pid: number; key: string; token: string; since: string }
const stat = (file: string) => lstatSync(file, { throwIfNoEntry: false });
function safeMarker(marker: string) {
	const s = stat(marker);
	return (!s || (s.isFile() && s.uid === process.getuid?.() && s.nlink === 1 && s.size === 0)) &&
		!["-wal", "-shm", "-journal"].some(suffix => stat(marker + suffix));
}
function dead(pid: number): boolean {
	try { process.kill(pid, 0); return false; }
	catch (e) { return (e as NodeJS.ErrnoException).code === "ESRCH"; }
}

/** A crash can leave the private name, the published name, or both hard links. Retire the public name
 * first. A temporary must never retire a lock while that generation can still have a public name. */
function ownedLinks(folder: string, name: string, g: Generation, info: Stats): boolean {
	if ((info.mode & 0o777) !== 0o600) return false;
	const published = `${g.key}.json`, temp = `.${g.token}.tmp`;
	if (name === temp) return info.nlink === 1 && !stat(join(folder, published));
	if (name !== published) return false;
	if (info.nlink === 1) return true;
	const pair = stat(join(folder, temp));
	return info.nlink === 2 && pair?.dev === info.dev && pair.ino === info.ino;
}

const BATCH = 12;
let after = "";
/** Visit at most one batch of candidate bodies per reservation, rotating past live and unrecognised files.
 * Age alone never suffices. Loose SQLite files have no owner identity and are not candidates. */
export function sweep(folder: string, keep: string, cutoff: number, identify: (raw: string) => Generation | undefined) {
	try {
		if (!process.getuid) return;
		const dir = lstatSync(folder);
		if (!dir.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o077)) return;
		if (![dirname(folder), dirname(dirname(folder))].every(path => lstatSync(path).isDirectory())) return;
		const names = readdirSync(folder).filter(n => /^(?:[a-f0-9]{32}\.json|\.[a-f0-9]{24}\.tmp)$/.test(n) && n !== keep).sort();
		const start = Math.max(0, names.findIndex(n => n > after));
		for (let i = 0; i < Math.min(BATCH, names.length); i++) {
			const name = names[(start + i) % names.length], file = join(folder, name);
			after = name;
			try {
				const s = lstatSync(file);
				if (!s.isFile() || s.mtimeMs >= cutoff || s.uid !== dir.uid) continue;
				const seen = read(file);
				if (!seen || seen.at >= cutoff) continue;
				const owner = identify(seen.raw);
				if (!owner || Date.parse(owner.since) >= cutoff) continue;
				const confirm = (info: Stats) => info.dev === s.dev && info.ino === s.ino && ownedLinks(folder, name, owner, info) && dead(owner.pid);
				if (confirm(seen.info)) free(file, seen.raw, seen.at, confirm);
			} catch { /* gone or uncertain */ }
		}
	} catch { /* optional housekeeping */ }
}

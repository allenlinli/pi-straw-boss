import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readFileSync, unlinkSync } from "node:fs";
import { dirname, join } from "node:path";

export const remove = (file: string) => { try { unlinkSync(file); } catch { /* gone */ } };
export const MAX_BYTES = 1024 * 1024;
export function read(file: string) {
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
export function free(file: string, raw: string, staleAt?: number): "busy" | undefined {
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

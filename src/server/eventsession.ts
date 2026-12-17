import { randomUUID } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readSync, realpathSync } from "node:fs";
import { basename, join } from "node:path";
import type { Slot } from "./record.ts";
import type { RunRecord } from "./towerrunstore.ts";
import { HEAD_KEY, safe, towerDir, towersDir } from "./towerstore.ts";

// A service's state directory can be removed wholesale when its workspace disappears. Never put a transcript there:
// someone can join an automatic run. The run id partitions the directory; pi's independently issued id binds the file.
export interface EventSession {
	id: string;
	/** A conflicting report disowns the file permanently. */
	reported?: boolean;
	/** Identity and change time at pi exit. Without it no record can expire a transcript. */
	seal?: string;
}

function directory(slot: Slot, r: RunRecord, create = false) {
	if (!r.workspace || !r.id || r.workspace === HEAD_KEY || r.kind !== "local" || r.hand !== undefined || r.chapter !== undefined || r.conversation !== undefined || towerDir(slot, r.workspace) !== join(towersDir(slot), safe(r.workspace))) throw new Error("not a workspace event run");
	let dir = realpathSync(slot.dir);
	const parts = ["tower-sessions", safe(r.workspace), safe(r.id)];
	for (const [i, part] of parts.entries()) {
		dir = join(dir, part);
		if (create && (i === parts.length - 1 || !lstatSync(dir, { throwIfNoEntry: false }))) mkdirSync(dir, { mode: 0o700 });
		const st = lstatSync(dir);
		if (!st.isDirectory() || (process.getuid && (st.uid !== process.getuid() || st.mode & 0o077))) throw new Error("not a private tower session folder");
	}
	return dir;
}

/** The final directory must be new, never an existing directory pi could resume from by id. */
export function eventArgs(slot: Slot, r: RunRecord): string[] {
	const dir = directory(slot, r, true);
	r.eventSession = { id: randomUUID() };
	return ["--session-dir", dir, "--session-id", r.eventSession.id];
}

/** pi reports before it flushes the session. Don't infer ownership from a path or name alone. */
export function reportSession(r: RunRecord, file: string, session: unknown) {
	const event = r.eventSession;
	if (event) event.reported = event.reported !== false && session === event.id && (r.file === undefined || r.file === file);
	r.file = file;
}

/** The same gate for the tower, the read-only event chip and expiry. Recheck even for a cached GUI reference. */
export function verifiedSession(slot: Slot, workspace: string, r: RunRecord, opened?: number) {
	try {
		const event = r.eventSession, file = r.file;
		if (!file || workspace !== r.workspace || r.claimed !== true || event?.reported !== true || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(event.id)) return;
		const name = basename(file);
		if (!name.endsWith(`_${event.id}.jsonl`) || file !== join(directory(slot, r), name)) return;
		const at = lstatSync(file, { bigint: true });
		if (!at.isFile() || realpathSync(file) !== file) return;
		const fd = opened ?? openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
		try {
			const st = fstatSync(fd, { bigint: true });
			if (!st.isFile() || st.dev !== at.dev || st.ino !== at.ino || st.nlink !== 1n || (process.getuid && st.uid !== BigInt(process.getuid()))) return;
			const seal = `${st.dev}:${st.ino}:${st.ctimeNs}:${st.mtimeNs}:${st.size}`;
			if (event.seal !== undefined && seal !== event.seal) return;
			const buf = Buffer.allocUnsafe(8192), bytes = readSync(fd, buf, 0, buf.length, 0), end = buf.subarray(0, bytes).indexOf(10);
			if (end < 0) return;
			const h = JSON.parse(buf.toString("utf8", 0, end));
			if (h.type !== "session" || h.id !== event.id || h.parentSession !== undefined || new Date(h.timestamp).toISOString() !== h.timestamp || name !== `${h.timestamp.replace(/[:.]/g, "-")}_${event.id}.jsonl`) return;
			return { file, seal, size: Number(st.size) };
		} finally { if (opened === undefined) closeSync(fd); }
	} catch { return; } // not flushed yet, unreadable, or no longer the file this run reported
}

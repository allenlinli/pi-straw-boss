import { createHash } from "node:crypto";
import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { readOwnedText } from "./record.ts";
import type { QueuedEvent } from "./towerstore.ts";
import type { RunRecord } from "./towerrunstore.ts";

// The only in-progress batch in a workspace. Publishing this file fences the entire selection
// before the first move. Renaming it into the archive publishes the result after the last one.
export const PENDING = "queue-hold.pending.json", ARCHIVE = "quarantine", INHERITED = "queue-inherited.json";
export const EVENT_ID = /^[a-f0-9]{16}$/, SNAPSHOT = /^(0|[1-9]\d{0,15})-[a-f0-9]{64}$/;
export interface Entry extends Pick<QueuedEvent, "id" | "seq" | "kind" | "at"> {
	bytes: number;
	sha256: string;
	legacy?: true;
}
/** Keep the evidence behind an automatic selection after the rolling run history expires. */
export type Fault = Pick<RunRecord, "id" | "startedAt" | "endedAt" | "pid" | "started" | "claimed" | "outcome" | "events" | "acted" | "covered" | "lease">;
export interface Selection { owner: string; service: string | null; rows: Entry[]; fault?: Fault }
export interface Journal extends Selection {
	snapshot: string;
	operation: "quarantine" | "restore";
	started: string;
}
export const digest = (value: string) => createHash("sha256").update(value).digest("hex");
export function token({ owner, service, rows, fault }: Selection): string {
	return `${rows.at(-1)?.seq ?? 0}-${digest(JSON.stringify({ owner, service, rows, fault }))}`;
}
export const stat = (path: string) => lstatSync(path, { throwIfNoEntry: false });
export function directory(path: string): boolean {
	const info = stat(path);
	if (!info) return false;
	if (!info.isDirectory() || (process.getuid && info.uid !== process.getuid() && info.uid !== 0)) throw new Error("Unsafe tower directory");
	return true;
}
export function owned(path: string): string {
	const info = stat(path);
	if (!info?.isFile() || info.nlink !== 1) throw new Error("Unsafe or missing tower file");
	const raw = readOwnedText(path);
	if (raw === undefined || info.size !== Buffer.byteLength(raw)) throw new Error("Unreadable tower file");
	return raw;
}
export function parse<T>(text: string): T {
	try { return JSON.parse(text) as T; } catch { throw new Error("Unreadable tower evidence"); }
}
export function journal(path: string): Journal | undefined {
	if (!stat(path)) return;
	const j = parse<Journal>(owned(path));
	if (!j || !["restore", "quarantine"].includes(j.operation) || !SNAPSHOT.test(j.snapshot) || !Array.isArray(j.rows) || !j.rows.length ||
		!j.rows.every(r => r && EVENT_ID.test(r.id) && Number.isSafeInteger(r.seq) && r.seq >= 0) || token(j) !== j.snapshot) throw new Error("Invalid queue hold evidence");
	return j;
}
export const pending = (base: string) => journal(join(base, PENDING));
export const archives = (base: string) => {
	const root = join(base, ARCHIVE);
	return directory(root) ? readdirSync(root).filter(n => SNAPSHOT.test(n)).sort() : [];
};
export const entryName = (row: Pick<Entry, "seq" | "id">) => `${String(row.seq).padStart(10, "0")}-${row.id}.json`;
export const originalPath = (base: string, row: Entry) => join(base, "queue", row.legacy ? "parked" : "", entryName(row));

/** A new service must not inherit the contents of an old workspace under a reused Herdr id.
 * Leave old files in place for the offline owner, out of both the waiting and parked lists. */
export function inherited(base: string): Set<string> {
	const file = join(base, INHERITED);
	if (!stat(file)) return new Set();
	const names = parse<string[]>(owned(file));
	if (!Array.isArray(names) || !names.every(n => typeof n === "string" && /^\d+-[\w-]+\.json$/.test(n))) throw new Error("Invalid inherited queue evidence");
	return new Set(names);
}
export function olderRows(base: string, cutoff: number): string[] | undefined {
	const held = inherited(base), before = held.size, busy = new Set(pending(base)?.rows.map(entryName));
	for (const dir of [join(base, "queue"), join(base, "queue", "parked")]) {
		if (!directory(dir)) continue;
		for (const name of readdirSync(dir)) {
			if (!name.endsWith(".json") || busy.has(name)) continue;
			const info = stat(join(dir, name));
			if (info && info.mtimeMs < cutoff) held.add(name);
		}
	}
	if (held.size > before) return [...held];
}

export function quarantineCount(base: string) {
	let count = 0, at = 0;
	for (const snapshot of archives(base)) {
		const folder = join(base, ARCHIVE, snapshot);
		if (!directory(folder) || stat(join(folder, 'restore.json'))) continue;
		const batch = journal(join(folder, 'quarantine.json'));
		if (!batch) continue;
		count += batch.rows.length;
		at = Math.max(at, Date.parse(batch.started) || 0);
	}
	return { count, at };
}

/** Sender retries must not recreate a held message, even when a crash lost its ordinary receipt. */
export function* heldMessages(base: string, kind: "intercom" | "notice" = "intercom"): Generator<QueuedEvent> {
	const active = pending(base), busy = new Set(active?.rows.map(entryName));
	for (const name of inherited(base)) {
		if (busy.has(name)) continue;
		const file = join(base, "queue", name);
		yield parse<QueuedEvent>(owned(stat(file) ? file : join(base, "queue", "parked", name)));
	}
	for (const snapshot of archives(base)) {
		const folder = join(base, ARCHIVE, snapshot);
		if (!directory(folder) || stat(join(folder, "restore.json"))) continue;
		const j = active?.snapshot === snapshot ? active : journal(join(folder, "quarantine.json"));
		if (!j) continue; // interrupted before the fence was published
		if (j.snapshot !== snapshot) throw new Error("Invalid queue hold identity");
		for (const row of j.rows) {
			if (row.kind !== kind) continue;
			const file = join(folder, entryName(row));
			const raw = owned(active === j && j.operation === "quarantine" && !stat(file) ? originalPath(base, row) : file);
			if (digest(raw) !== row.sha256) throw new Error("Changed quarantine evidence");
			yield parse<QueuedEvent>(raw);
		}
	}
}

import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { linkStateFrom, openStore, type Binding, type Tomb, type WorkRecord } from "@weihung1017/work-store";
import type { Item, Links } from "./rule.ts";
import { readSide, type Side, sideFile } from "./side.ts";
import { isItemId, itemsFrom, poolDir, poolKeys, poolProject, sideIds, storeDir, storeOf } from "./store.ts";

// Watch and display reads only. A claim, repair or other write still reads under the store's lock.
// Writers replace files atomically. Include identity as well as nanosecond change time: two writes
// can have the same length and mtime. Never cache a failed read or trust a directory's mtime.
function stamp(file: string): string | undefined {
	try {
		const s = statSync(file, { bigint: true, throwIfNoEntry: false });
		return s ? `${s.dev}:${s.ino}:${s.birthtimeNs}:${s.ctimeNs}:${s.mtimeNs}:${s.size}` : "missing";
	} catch { return undefined; }
}
interface FileCopy<T> { version: string; value: T }
function load<T>(file: string, last: FileCopy<T> | undefined, read: () => T | undefined): FileCopy<T> | undefined {
	const version = stamp(file);
	if (version === "missing") return undefined;
	if (last && version === last.version) return last;
	const value = read();
	return value === undefined ? undefined : { version: version ?? "", value };
}

function recordIds(dir: string) {
	try { return readdirSync(dir).sort().filter(n => n.endsWith(".json")).map(n => n.slice(0, -5)).filter(isItemId); }
	catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
}

export interface PoolSnapshot { /** The project actually read; its file can change after projects() listed it. */ project?: string; items: Item[]; links(): Links }
const empty = (): PoolSnapshot => ({ items: [], links: () => () => undefined });

function projectReader(stateDir: string, folder: string, project: string) {
	const store = storeOf(project), dir = storeDir(project), recordsDir = join(dir, "records");
	let records = new Map<string, FileCopy<WorkRecord>>(), sides = new Map<string, FileCopy<Side>>();
	let binding: FileCopy<Binding | undefined> | undefined, tombs: FileCopy<ReadonlyMap<string, Tomb>> | undefined;
	// Like store.linkStates(), use all records (including backlog and hidden items), tombs and the
	// current binding. A view with no links need not read store.json or encounter a broken counter.
	const links = (rows: WorkRecord[]) => {
		const info = stamp(join(dir, "store.json")), counter = stamp(join(dir, "counter.json"));
		const version = info && counter && `${info}/${counter}`;
		if (!binding || binding.version !== version) binding = { version: version ?? "", value: store.info()?.binding };
		// work-store keys its internal tomb cache by millisecond mtime, inode and size. On a new
		// file version start a fresh cache, keeping the store's own validation of bad tombs.
		tombs = load(join(dir, "tombs.json"), tombs, () => openStore(dir, { waitMs: 0 }).tombs());
		return linkStateFrom(rows, tombs?.value ?? new Map<string, Tomb>(), binding.value);
	};
	return (): PoolSnapshot => {
		const next = new Map<string, FileCopy<WorkRecord>>(), side = new Map<string, FileCopy<Side>>();
		for (const id of recordIds(recordsDir)) {
			const entry = load(join(recordsDir, `${id}.json`), records.get(id), () => store.get(id, { reach: true }));
			if (entry) next.set(id, entry);
		}
		const rows = [...next.values()].map(entry => entry.value);
		const items = itemsFrom(stateDir, project, rows, id => {
			const entry = load(sideFile(folder, id), sides.get(id), () => readSide(folder, id));
			if (entry) side.set(id, entry);
			return entry?.value;
		}, () => sideIds(folder));
		records = next;
		sides = side;
		return { project, items, links: () => links(rows) };
	};
}

/** One reader per consumer. Enumerate afresh on each pass; retain only the current projects and files. */
export function createPoolReader(stateDir: string) {
	const projects = new Map<string, FileCopy<string>>(), readers = new Map<string, ReturnType<typeof projectReader>>();
	const forget = (key: string) => { projects.delete(key); readers.delete(key); };
	const projectOf = (key: string) => {
		const folder = poolDir(stateDir, key), last = projects.get(key);
		const current = load(join(folder, "project.json"), last, () => poolProject(folder));
		if (current !== last) {
			forget(key);
			if (current) projects.set(key, current);
		}
		return current?.value;
	};
	return {
		projects() {
			const keys = poolKeys(stateDir);
			for (const key of projects.keys()) if (!keys.includes(key)) forget(key);
			return keys.flatMap(key => {
				const project = projectOf(key);
				return project === undefined ? [] : [{ key, project }];
			});
		},
		read(key: string): PoolSnapshot {
			const project = projectOf(key);
			if (project === undefined) return empty();
			let read = readers.get(key);
			if (!read) readers.set(key, read = projectReader(stateDir, poolDir(stateDir, key), project));
			return read();
		},
	};
}
export type PoolReader = ReturnType<typeof createPoolReader>;

import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import type { Slot } from "./record.ts";
import { sessionsRoot, underRoot } from "./bossconv.ts";
import type { RunRecord } from "./towerrunstore.ts";

// The inventory and the last-reference check read retained metadata, never a directory of pi conversations.
// A missing optional directory is normal. Skipping a broken entry would turn a partial count into permission to unlink.
async function folder(path: string) {
	const st = await lstat(path).catch((e: NodeJS.ErrnoException) => { if (e.code !== "ENOENT") throw e; });
	if (!st) return [];
	if (!st.isDirectory()) throw new Error("not a tower history directory");
	return readdir(path, { withFileTypes: true });
}
async function metadata(path: string) {
	if (!(await lstat(path)).isFile()) throw new Error("not a tower history record");
	return JSON.parse(await readFile(path, "utf8"));
}

async function* history(dir: string) {
	const towers = join(dir, "tower");
	const roots = [{ path: join(dir, "head"), head: true }];
	for (const item of await folder(towers)) {
		if (item.isSymbolicLink()) throw new Error("linked tower folder");
		if (item.isDirectory()) roots.push({ path: join(towers, item.name), head: false });
	}
	for (const { path, head } of roots) {
		const names = new Set((await folder(path)).map(e => e.name));
		const runs = join(path, "runs");
		const entries = names.has("runs") ? (await folder(runs)).filter(e => e.name.endsWith(".json")) : [];
		const records = await Promise.all(entries.map(async entry => {
			const r: RunRecord = await metadata(join(runs, entry.name));
			if (!r || typeof r.id !== "string" || typeof r.workspace !== "string" || (r.file !== undefined && typeof r.file !== "string")) throw new Error("invalid tower run record");
			return r;
		}));
		yield { path, head, names, records };
	}
}

/** Check other workspaces, even detached ones, the head, and other Herdr slots sharing the same state root. */
export async function references(slot: Slot) {
	const servers = join(slot.stateDir, "servers"), files = new Set<string>();
	const roots = [slot.stateDir];
	for (const item of await folder(servers)) {
		if (item.isSymbolicLink()) throw new Error("linked server folder");
		if (item.isDirectory()) roots.push(join(servers, item.name));
	}
	for (const root of roots) for await (const { path, names, records } of history(root)) {
		for (const r of records) if (r.file) files.add(r.file);
		for (const name of ["boss-session.json", "chapters.json"]) if (names.has(name)) {
			const data = await metadata(join(path, name));
			for (const row of name === "chapters.json" ? data : [data]) {
				if (typeof row.file !== "string") throw new Error("invalid conversation pointer");
				files.add(row.file);
			}
		}
	}
	return files;
}

/** An offline list, not a deletion plan. Group actual files rather than counting a shared chapter once per run. */
export async function legacyInventory(slot: Slot, env: NodeJS.ProcessEnv) {
	const groups = new Map<string, { workspace: string; id: string; kind: string; live: boolean; bossIn?: string }[]>();
	for await (const { head, records } of history(slot.dir)) for (const r of records) {
		if (r.eventSession || !r.file) continue;
		const file = underRoot(r.file, sessionsRoot(env));
		if (!file) continue;
		const runs = groups.get(file) ?? [];
		const kind = head ? "head" : r.kind === "ally" ? "ally" : r.hand ? "hand" : r.conversation ? "conversation" : "event";
		runs.push({ workspace: r.workspace, id: r.id, kind, live: !r.outcome, bossIn: r.bossIn });
		groups.set(file, runs);
	}
	return [...groups].map(([file, runs]) => ({ file, runs }));
}

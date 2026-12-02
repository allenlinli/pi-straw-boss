import { createHash, randomBytes, randomUUID } from "node:crypto";
import { closeSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { physical } from "../procs/worktree.ts";
import { repoAt } from "../topic.ts";
import { claimable, type Claim, type Item, nextDue, type PoolTask, withHistory } from "./rule.ts";

// The pool's store (docs/specs/2026-12-02-todo-pool.md §2): one folder per project under `<state dir>/pool/<key>/`, an item per file under `items/`, written by rename under the item's lock (`<id>.lock`, created
// `wx`, broken after 30 s), and the claim files under `moves/`: `todo/move-v1` files the claimant imports with `todo {action: "import", path, append: true}`. No pi imports: the server and the CLI write here too.

const LOCK_STALE_MS = 30_000, PURGE_MS = 7 * 24 * 3600_000;
const B32 = "abcdefghijklmnopqrstuvwxyz234567";
const mint = (prefix: string) => `${prefix}${[...randomBytes(10)].map((b) => B32[b % 32]).join("")}`;
export const newItemId = () => mint("p_"), newUid = () => mint("t_");
const ITEM_ID = /^p_[a-z2-7]{10}$/, KEY = /^[0-9a-f]{16}$/;
export const isItemId = (id: unknown): id is string => typeof id === "string" && ITEM_ID.test(id);

/** The project of a folder (its repository's main checkout, else its own real path) and its pool key, the first 16 hex of the path's sha256. */
export function poolKey(folder: string): { project: string; key: string } {
	const project = repoAt(folder)?.repo ?? physical(folder);
	return { project, key: createHash("sha256").update(project).digest("hex").slice(0, 16) };
}
export const poolsDir = (stateDir: string) => join(stateDir, "pool");
export const poolDir = (stateDir: string, key: string) => { if (!KEY.test(key)) throw new Error(`not a pool key: ${key.slice(0, 20)}`); return join(poolsDir(stateDir), key); };
const itemsDir = (stateDir: string, key: string) => join(poolDir(stateDir, key), "items");
export const movesDir = (stateDir: string, key: string) => join(poolDir(stateDir, key), "moves");
const itemFile = (stateDir: string, key: string, id: string) => { if (!isItemId(id)) throw new Error(`not a pool item id: ${String(id).slice(0, 20)}`); return join(itemsDir(stateDir, key), `${id}.json`); };
export const claimFile = (stateDir: string, key: string, id: string, n: number) => join(movesDir(stateDir, key), `${id}-${n}.json`);

function put(file: string, value: unknown): void {
	mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
	const temp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
	try { writeFileSync(temp, `${JSON.stringify(value)}\n`, { mode: 0o600 }); renameSync(temp, file); } catch (error) { rmSync(temp, { force: true }); throw error; }
}
const pause = (ms: number) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
/** `fn` under the item's lock file, created `wx`; a lock older than 30 s is broken (§2). */
export function withItemLock<T>(stateDir: string, key: string, id: string, fn: () => T): T {
	const lock = `${itemFile(stateDir, key, id).slice(0, -".json".length)}.lock`;
	mkdirSync(itemsDir(stateDir, key), { recursive: true, mode: 0o700 });
	for (let i = 0; ; i++) {
		try { closeSync(openSync(lock, "wx", 0o600)); break; } catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
		}
		try { if (Date.now() - statSync(lock).mtimeMs > LOCK_STALE_MS) { rmSync(lock, { force: true }); continue; } } catch { continue; }
		if (i >= 3000) throw new Error(`pool item ${id} stays locked; try again`);
		pause(10);
	}
	try { return fn(); } finally { rmSync(lock, { force: true }); }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** One item as written, or none when it fails the shape check. */
export function readItem(stateDir: string, key: string, id: string): Item | undefined {
	try {
		const v = JSON.parse(readFileSync(itemFile(stateDir, key, id), "utf8")) as Item;
		return v?.v === 1 && v.id === id && isObject(v.task) && typeof v.task.subject === "string" && ["open", "claimed", "done", "dropped"].includes(v.state) && Array.isArray(v.history) ? v : undefined;
	} catch { return undefined; }
}
export const writeItem = (stateDir: string, key: string, it: Item) => put(itemFile(stateDir, key, it.id), it);
/** Every item of one pool. */
export function readItems(stateDir: string, key: string): Item[] {
	let names: string[] = [];
	try { names = readdirSync(itemsDir(stateDir, key)).filter((n) => n.endsWith(".json")); } catch { /* none yet */ }
	return names.flatMap((n) => ((it) => (it ? [it] : []))(readItem(stateDir, key, n.slice(0, -5))));
}
/** Every pool of the state folder: its key and project. */
export function readPools(stateDir: string): { key: string; project: string }[] {
	let names: string[] = [];
	try { names = readdirSync(poolsDir(stateDir)).filter((n) => KEY.test(n)); } catch { /* none yet */ }
	return names.flatMap((key) => { try { const p = JSON.parse(readFileSync(join(poolDir(stateDir, key), "project.json"), "utf8")); return typeof p?.project === "string" ? [{ key, project: p.project as string }] : []; } catch { return []; } });
}

export interface PostInput { project: string; task: PoolTask; by: string; name?: string; now: number; kind?: Item["kind"]; every?: number; for?: { session: string; until: number }; after?: string[] }
/** A new item, open, with a uid minted when its task has none; a standing one is due at once. */
export function postItem(stateDir: string, o: PostInput): Item {
	const { project, key } = poolKey(o.project), id = newItemId();
	put(join(poolDir(stateDir, key), "project.json"), { project, key });
	const kind = o.every !== undefined ? "standing" : (o.kind ?? "once");
	const it: Item = { v: 1, id, project, kind, task: { ...o.task, uid: o.task.uid ?? newUid() }, posted: { by: o.by, ...(o.name ? { name: o.name } : {}), at: o.now }, ...(o.for ? { for: o.for } : {}), ...(o.after?.length ? { after: o.after } : {}), ...(kind === "standing" ? { every: o.every!, due: o.now } : {}), state: "open", runs: 0, history: [{ at: o.now, what: "posted", by: o.by }] };
	withItemLock(stateDir, key, id, () => writeItem(stateDir, key, it));
	return it;
}

export interface ClaimInput { by: string; now: number; /** A main opened for this claim: held until then (review F007). */ opening?: number; /** The uids the claimant's list holds: one of them gets a fresh uid. */ uids?: ReadonlySet<string>; pid?: number; lease?: number; /** The claimant's lineage head, for a directed item. */ who?: string }
/** The claim (§4, "The call"): under the item's lock it must be claimable; the claim file is written first, then the item `claimed`. */
export function claimItem(stateDir: string, key: string, id: string, o: ClaimInput): { item: Item; file: string; n: number } | { refusal: string } {
	return withItemLock(stateDir, key, id, () => {
		const it = readItem(stateDir, key, id);
		if (!it) return { refusal: `no pool item ${id}` };
		if (it.state === "claimed") return { refusal: `pool item ${id} is claimed by ${it.claim?.by ?? "another"} (claim ${it.claim?.n ?? "?"})` };
		if (!claimable(it, readItems(stateDir, key), o.now, o.who ?? o.by)) return { refusal: `pool item ${id} is not claimable now (${it.state !== "open" ? it.state : it.kind === "standing" && (it.due ?? 0) > o.now ? "not due yet" : it.for && o.now < it.for.until ? `directed at ${it.for.session.slice(0, 8)}` : "its after items are not done"})` };
		const n = (it.claims ?? it.claim?.n ?? 0) + 1, uid = it.kind === "standing" || (it.task.uid && o.uids?.has(it.task.uid)) || !it.task.uid ? newUid() : it.task.uid;
		const file = claimFile(stateDir, key, id, n), task = { ...it.task, uid, id: 1, status: "pending", metadata: { ...(it.task.metadata ?? {}), pool: { key, item: id, claim: n } } };
		put(file, { kind: "todo/move-v1", moveId: randomUUID(), from: `pool:${key}`, to: o.by, tasks: [task] });
		const claim: Claim = { n, by: o.by, at: o.now, uid, ...(o.pid !== undefined ? { pid: o.pid } : {}), ...(o.lease !== undefined ? { lease: o.lease } : {}), ...(o.opening !== undefined ? { opening: o.opening } : {}) };
		const next: Item = { ...it, state: "claimed", claim, claims: n, history: withHistory(it, { at: o.now, what: "claimed", n, by: o.by }) };
		writeItem(stateDir, key, next);
		return { item: next, file, n };
	});
}

/** Changes the item under its lock when its claim is still `n` (or `n` is left out); the change returns the item to write, or none. */
export function updateItem(stateDir: string, key: string, id: string, n: number | undefined, change: (it: Item) => Item | undefined): Item | undefined {
	return withItemLock(stateDir, key, id, () => {
		const it = readItem(stateDir, key, id);
		if (!it || (n !== undefined && (it.state !== "claimed" || it.claim?.n !== n))) return undefined;
		const next = change(it);
		if (next) writeItem(stateDir, key, next);
		return next;
	});
}

/** The task as it goes back to the pool: the holder's latest copy (`copy`), status pending and owner cleared, its runs, binding and evidence kept; `metadata.pool` dropped. */
export function backTask(it: Item, copy?: Record<string, unknown>): PoolTask {
	if (!copy) return it.task;
	const { id: _id, status: _s, blockedBy: _b, origin: _o, moved: _m, owner: _w, ...rest } = copy;
	const metadata = isObject(rest.metadata) ? (({ pool: _p, ...m }) => m)(rest.metadata as Record<string, unknown>) : undefined;
	return { ...(rest as PoolTask), uid: it.task.uid ?? (rest.uid as string | undefined), ...(metadata ? { metadata } : {}) } as PoolTask;
}
/** A claim given back (`pool return`, the lease, a delete of the holder's copy): open again with the latest copy; a standing item due as `nextDue` says. `drop` drops it instead. */
export function returnItem(stateDir: string, key: string, id: string, o: { n: number; now: number; why: string; copy?: Record<string, unknown>; drop?: boolean; due?: { due: number; returns: number; held?: true } }): Item | undefined {
	return updateItem(stateDir, key, id, o.n, (it) => {
		const { claim: _c, ...rest } = it, due = o.due ?? (it.kind === "standing" && !o.drop ? nextDue(it, o.now, "returned") : undefined); // every return path counts a standing item's returns (review F014)
		return { ...rest, task: backTask(it, o.copy), state: o.drop ? "dropped" : "open", ...(due ? { due: due.due, returns: due.returns, ...(due.held ? { held: { at: o.now } } : {}) } : {}), last: { at: o.now, outcome: o.drop ? "dropped" : "returned", by: it.claim?.by }, history: withHistory(it, { at: o.now, what: o.drop ? "dropped" : "returned", n: o.n, by: it.claim?.by, why: o.why.slice(0, 200) }) };
	});
}
/** An item and its claim files gone at once: a `pool run` the device had no room for (review F002). */
export function removeItem(stateDir: string, key: string, id: string): void {
	withItemLock(stateDir, key, id, () => rmSync(itemFile(stateDir, key, id), { force: true }));
	try { for (const f of readdirSync(movesDir(stateDir, key))) if (f.startsWith(`${id}-`)) rmSync(join(movesDir(stateDir, key), f), { force: true }); } catch { /* no moves */ }
}
/** Every pool's `done` and `dropped` items past 7 days go, with their claim files. */
export function purgeItems(stateDir: string, now: number): void {
	for (const { key } of readPools(stateDir)) for (const it of readItems(stateDir, key)) {
		if ((it.state !== "done" && it.state !== "dropped") || now - (it.last?.at ?? it.history.at(-1)?.at ?? 0) < PURGE_MS) continue;
		rmSync(itemFile(stateDir, key, it.id), { force: true });
		try { for (const f of readdirSync(movesDir(stateDir, key))) if (f.startsWith(`${it.id}-`)) rmSync(join(movesDir(stateDir, key), f), { force: true }); } catch { /* no moves */ }
	}
}
/** The claim's task completed (§4, "Done"): `done`, or for a standing item open again at its next due; `last` names who and the newest passing sha. Nothing when the claim is no longer `n`. */
export function finishItem(stateDir: string, key: string, id: string, o: { n: number; now: number; sha?: string }): Item | undefined {
	return updateItem(stateDir, key, id, o.n, (it) => {
		const { claim: _c, ...rest } = it, last = { at: o.now, outcome: "done" as const, by: it.claim?.by, ...(o.sha ? { sha: o.sha } : {}) };
		const line = withHistory(it, { at: o.now, what: "done", n: o.n, by: it.claim?.by });
		return it.kind === "standing" ? { ...rest, state: "open", due: o.now + (it.every ?? 0), returns: 0, runs: it.runs + 1, last, history: line } : { ...rest, state: "done", runs: it.runs + 1, last, history: line };
	});
}
/** The pool that holds item `id`, searched over every pool of the state folder. */
export function findItem(stateDir: string, id: string): { key: string; item: Item } | undefined {
	for (const { key } of readPools(stateDir)) { const item = readItem(stateDir, key, id); if (item) return { key, item }; }
	return undefined;
}
/** `pool.enabled` of `<state dir>/config.json`: false turns the pool off (§8, Removability); anything else, or no file, leaves it on. Read at each call. */
export function poolEnabled(stateDir: string): boolean {
	try { return (JSON.parse(readFileSync(join(stateDir, "config.json"), "utf8")) as { pool?: { enabled?: unknown } }).pool?.enabled !== false; } catch { return true; }
}
/** Every pool item of the device for its capacity row, or none while the pool is off. */
export const devicePool = (stateDir: string): Item[] | undefined => (poolEnabled(stateDir) ? readPools(stateDir).flatMap((p) => readItems(stateDir, p.key)) : undefined);

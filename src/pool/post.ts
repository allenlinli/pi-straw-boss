import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { everyOf, FOR_MS, type Item, type PoolTask } from "./rule.ts";
import { isItemId, poolDir, poolKey, postItem } from "./store.ts";

// Posting to the pool (docs/specs/2026-12-02-todo-pool.md §3): fresh work (sb mints the uid; a `boundBranch` with `start` is refused, only a launch sets one), and work moved from a list with
// `todo {action: "move", to: "pool"}`, each task one item and the batch's `blockedBy` its `after`. A move is posted once: its `moveId` is marked in the pool, so the turn's end, the server's sweep and a `pool post`
// of the same file post nothing twice. No pi imports: the session, the server and the CLI post here.

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
export const SUBJECT_MAX = 200;

/** A fresh task checked: a subject, optional text fields, points 0 to 10, metadata an object without a started branch binding. Throws what to fix. */
export function checkTask(raw: unknown): PoolTask {
	if (!isObject(raw) || typeof raw.subject !== "string" || !raw.subject.trim() || raw.subject.length > SUBJECT_MAX) throw new Error(`task needs a subject of 1 to ${SUBJECT_MAX} characters`);
	for (const f of ["description", "activeForm", "anchor"] as const) if (raw[f] !== undefined && typeof raw[f] !== "string") throw new Error(`task.${f} has to be text`);
	if (raw.points !== undefined && !(typeof raw.points === "number" && raw.points >= 0 && raw.points <= 10)) throw new Error("task.points is a number from 0 to 10");
	if (raw.metadata !== undefined && !isObject(raw.metadata)) throw new Error("task.metadata has to be an object");
	const bound = isObject(raw.metadata) ? raw.metadata.boundBranch : undefined;
	if (isObject(bound) && bound.start !== undefined) throw new Error("task.metadata.boundBranch may not carry start: only a launch sets it (pi-todo-ledger CONTRACT, Branch binding); post it without start");
	if (isObject(raw.metadata) && raw.metadata.pool !== undefined) throw new Error("task.metadata.pool is sb's: leave it out");
	const { subject, description, activeForm, anchor, points, metadata } = raw as PoolTask;
	return { subject: subject.trim(), ...(description ? { description } : {}), ...(activeForm ? { activeForm } : {}), ...(anchor ? { anchor } : {}), ...(points !== undefined ? { points } : {}), ...(metadata ? { metadata } : {}) };
}

export interface PostOpts { project: string; by: string; name?: string; now: number; every?: string; for?: string; forMs?: number; after?: string[]; device?: Item["device"] }
const common = (o: PostOpts) => ({ project: o.project, by: o.by, ...(o.name ? { name: o.name } : {}), now: o.now, ...(o.device ? { device: o.device } : {}), ...(o.every ? { every: everyOf(o.every) } : {}), ...(o.for ? { for: { session: o.for, until: o.now + (o.forMs ?? FOR_MS) } } : {}) });
/** Fresh work: one item. */
export function postTask(stateDir: string, raw: unknown, o: PostOpts): Item {
	const task = checkTask(raw);
	if (o.after?.some((id) => !isItemId(id))) throw new Error("after lists pool item ids (p_…)");
	return postItem(stateDir, { ...common(o), task, ...(o.after?.length ? { after: o.after } : {}) });
}

/** A ledger move file whose destination is `pool`: its id, source and tasks; throws when it is none. */
export function readPoolMove(file: string): { moveId: string; from: string; tasks: Json[] } {
	let m: unknown;
	try { m = JSON.parse(readFileSync(file, "utf8")); } catch (error) { throw new Error(`the move file cannot be read (${(error as Error).message.slice(0, 120)})`); }
	if (!isObject(m) || m.kind !== "todo/move-v1" || typeof m.moveId !== "string" || typeof m.from !== "string" || !Array.isArray(m.tasks)) throw new Error("that is no todo/move-v1 file");
	if (m.to !== "pool") throw new Error(`that move went to ${JSON.stringify(m.to)}, not to "pool": move the todos with todo {"action":"move","ids":[…],"to":"pool"}`);
	return { moveId: m.moveId, from: m.from, tasks: m.tasks.filter(isObject) };
}
const markOf = (stateDir: string, key: string, moveId: string) => join(poolDir(stateDir, key), "ingested", encodeURIComponent(moveId));
/** A ledger task as a pool task: without `id`, `status`, `blockedBy`, `origin` and `moved`; every other field kept, the branch binding with its start too (the ledger judged the move). */
export const poolTaskOf = (t: Json): PoolTask => (({ id: _i, status: _s, blockedBy: _b, origin: _o, moved: _m, ...rest }) => rest as PoolTask)(t);

/** Posts a move to `pool`: each task one item, in id order, its `blockedBy` inside the batch its `after`. `from` must be the poster's session when given. A move posted before posts nothing again. */
export function postMove(stateDir: string, file: string, o: PostOpts & { from?: string }): Item[] {
	const m = readPoolMove(file);
	if (o.from !== undefined && m.from !== o.from) throw new Error("that move is another session's: post your own moves");
	const { key } = poolKey(o.project), mark = markOf(stateDir, key, m.moveId);
	try { readFileSync(mark); return []; } catch { /* not posted yet */ }
	const ids = new Map<number, string>(), out: Item[] = [];
	for (const t of [...m.tasks].sort((a, b) => Number(a.id) - Number(b.id))) {
		const after = (Array.isArray(t.blockedBy) ? t.blockedBy : []).flatMap((d) => (ids.has(d as number) ? [ids.get(d as number)!] : []));
		const it = postItem(stateDir, { ...common(o), task: poolTaskOf(t), ...(after.length ? { after } : {}) });
		ids.set(Number(t.id), it.id);
		out.push(it);
	}
	mkdirSync(join(mark, ".."), { recursive: true, mode: 0o700 });
	writeFileSync(mark, `${JSON.stringify({ at: o.now, items: out.map((i) => i.id) })}\n`, { mode: 0o600 });
	rmSync(file, { force: true });
	return out;
}

/** The server's start sweep: every move file of the ledger's folder whose destination is `pool`, posted for its source's project (`projectOf`, none: left for its session's own turn end). Returns how many items. */
export function sweepMoves(stateDir: string, ledgerMoves: string, now: number, projectOf: (from: string) => string | undefined): number {
	let names: string[] = [], n = 0;
	try { names = readdirSync(ledgerMoves).filter((f) => f.endsWith(".json")); } catch { return 0; }
	for (const name of names) {
		const file = join(ledgerMoves, name);
		let m: ReturnType<typeof readPoolMove>;
		try { m = readPoolMove(file); } catch { continue; }
		const project = projectOf(m.from);
		if (!project) continue;
		try { n += postMove(stateDir, file, { project, by: `session:${m.from}`, now }).length; } catch { /* the next sweep tries again */ }
	}
	return n;
}

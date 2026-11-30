import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { clean, safeSession } from "./board.ts";
import { checkTopic, entryName, repoAt, type Topic, type TopicInput, topicCovers, withTopicLock } from "./topic.ts";
import { taskTargets } from "./topicgate.ts";

// A fork (docs/specs/2026-11-30-boss-fork.md): a main moves named todos to a session id sb reserves, the tower opens the main under that id with the topic it records, and that main imports them. Its record is
// `<state>/forks/<target session id>.json`, read by the source, the opener and the target; every write takes the record's lock and never moves its step back. No pi imports: the sb server's opener reads it too.

export { FORK_OWED_ENTRY as FORK_ENTRY } from "./owed.ts";
export const FORK_IDS = 50;
export type ForkStep = "reserved" | "moved" | "asked" | "opened" | "imported";
const STEPS: readonly ForkStep[] = ["reserved", "moved", "asked", "opened", "imported"];
/** A reply the source owed that moves with the work: its asker, when it came, its first words, and whether a tower asked it (a call_tower answers that one). */
export interface ForkReply { id: string; from: { id: string; name?: string }; at: number; text: string; tower: boolean }
export interface Fork {
	v: 1;
	/** The reserved session id of the new main, which names the record. */
	id: string;
	source: { id: string; name: string; workspace: string; cwd: string };
	ids: number[];
	tasks: { id: number; uid?: string; subject: string }[];
	topic: Pick<Topic, "name" | "scope" | "repos">;
	why: string;
	replies: ForkReply[];
	step: ForkStep;
	at: number;
	/** How many times the source asked the tower. */
	asks: number;
	moveId?: string;
	movePath?: string;
	opened?: { tab: string; pane: string; at: number; tower: string };
	imported?: { at: number; ids: { from: number; to: number }[] };
}
type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

export const forksDir = (stateDir: string) => join(stateDir, "forks");
const fileOf = (dir: string, id: string) => join(dir, `${id}.json`);
export const handoffPath = (dir: string, id: string) => join(dir, `${id}.md`);
export const stepAt = (step: ForkStep) => STEPS.indexOf(step);

/** The record of fork `id`, or none: a file that fails the structure check is none. */
export function readFork(dir: string, id: string): Fork | undefined {
	if (!safeSession(id)) return undefined;
	try {
		const raw = JSON.parse(readFileSync(fileOf(dir, id), "utf8")) as Fork;
		const ok = raw?.v === 1 && raw.id === id && STEPS.includes(raw.step) && Array.isArray(raw.ids) && raw.ids.every((n) => Number.isSafeInteger(n)) && isObject(raw.source) && typeof raw.source.id === "string" && typeof raw.source.cwd === "string" && isObject(raw.topic) && Array.isArray(raw.replies);
		return ok ? raw : undefined;
	} catch {
		return undefined;
	}
}
const put = (dir: string, fork: Fork) => {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const file = fileOf(dir, fork.id), temp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
	writeFileSync(temp, `${JSON.stringify(fork)}\n`, { mode: 0o600 });
	renameSync(temp, file);
};
const locked = <T>(dir: string, id: string, fn: () => T): T => {
	if (!safeSession(id)) throw new Error(`The fork id ${JSON.stringify(id).slice(0, 80)} names no file`);
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	return withTopicLock(fileOf(dir, id), fn);
};
/** The first record of a fork; a record already there stands and is returned. */
export const createFork = (dir: string, fork: Fork): Fork => locked(dir, fork.id, () => readFork(dir, fork.id) ?? (put(dir, fork), fork));
/** Fork `id` with `patch`, under its lock: its step is the later of the record's and `step`, so a late write of an earlier step never undoes a later one. None when there is no record. */
export function advanceFork(dir: string, id: string, step: ForkStep, patch: Partial<Omit<Fork, "v" | "id" | "step">> = {}): Fork | undefined {
	return locked(dir, id, () => {
		const now = readFork(dir, id);
		if (!now) return undefined;
		const whole: Fork = { ...now, ...patch, step: stepAt(step) > stepAt(now.step) ? step : now.step };
		put(dir, whole);
		return whole;
	});
}
/** Removes a fork's record and handoff: a reserved fork whose move committed nothing, or an imported one a week on. */
export function dropFork(dir: string, id: string): void {
	if (!safeSession(id)) return;
	for (const f of [fileOf(dir, id), handoffPath(dir, id)]) rmSync(f, { force: true });
}
/** Every record of the folder that passes the check; the imported ones older than a week are removed on the way. */
export function readForks(dir: string, now: number): Fork[] {
	let names: string[] = [];
	try { names = readdirSync(dir).filter((n) => n.endsWith(".json")); } catch { /* no fork yet */ }
	return names.flatMap((n) => {
		const f = readFork(dir, n.slice(0, -5));
		if (f?.step === "imported" && now - (f.imported?.at ?? f.at) > 7 * 24 * 3600_000) return (dropFork(dir, f.id), []);
		return f ? [f] : [];
	});
}

/** A run pi-subagents' registry of this process still holds: its run id, name and role. */
export interface Running { id: string; name?: string; agent?: string }
const REGISTRY = Symbol.for("pi-subagents/runtime");
/** The runs this process still waits on (`Symbol.for("pi-subagents/runtime").runningSubagents`), or none when no subagent host loaded the registry: then no child of this process runs. */
export function runningChildren(): Running[] | undefined {
	const map = (globalThis as Record<symbol, { runningSubagents?: unknown } | undefined>)[REGISTRY]?.runningSubagents;
	if (!(map instanceof Map)) return undefined;
	return [...map.values()].flatMap((r): Running[] => (isObject(r) && typeof r.id === "string" ? [{ id: r.id, ...(typeof r.name === "string" ? { name: r.name } : {}), ...(typeof r.agent === "string" ? { agent: r.agent } : {}) }] : []));
}
/** The running child a task is bound to: a run of its `metadata.herdr` (`id`, `runs[].id`, the ledger's launch binding), else a run named as its `owner`. */
export function childOf(task: Json, runs: readonly Running[]): Running | undefined {
	const herdr = isObject(task.metadata) && isObject(task.metadata.herdr) ? task.metadata.herdr : {};
	const ids = new Set([herdr.id, ...(Array.isArray(herdr.runs) ? herdr.runs.map((r) => (isObject(r) ? r.id : undefined)) : [])].filter((x): x is string => typeof x === "string"));
	const owner = typeof task.owner === "string" ? task.owner.trim().toLowerCase() : "";
	return runs.find((r) => ids.has(r.id)) ?? (owner ? runs.find((r) => r.name?.trim().toLowerCase() === owner) : undefined);
}
/** The refusal of a batch with a task whose child still runs (the boss: 「已經派工的 todo 必須等結束」), naming each task and its child; none when no child runs one. `then` says what to do after. */
export function liveRefusal(tasks: readonly unknown[], ids: readonly number[], then: string, runs = runningChildren()): string | undefined {
	if (!runs?.length) return undefined;
	const lines = ids.flatMap((id) => {
		const t = tasks.find((x): x is Json => isObject(x) && x.id === id && x.status !== "deleted"), c = t && childOf(t, runs);
		return t && c ? [`sb: todo #${id} «${clean(t.subject, 60)}» has a child that still runs: ${clean(c.agent, 20) || "subagent"} «${clean(c.name ?? c.id, 40)}» (run ${c.id.slice(0, 8)}).`] : [];
	});
	return lines.length ? [...lines, `Wait for its result, then ${then}; nothing moved.`].join("\n") : undefined;
}

/** The edges a move cuts, between a task of the batch and one that stays: `open` when both ends are pending or in progress (refused), else `settled` (an end completed or deleted, dropped). */
export function crossings(tasks: readonly Json[], ids: ReadonlySet<number>): { open: [number, number][]; settled: number } {
	const byId = new Map(tasks.map((t) => [t.id as number, t])), live = (t: Json | undefined) => t?.status === "pending" || t?.status === "in_progress", open: [number, number][] = [];
	let settled = 0;
	for (const t of tasks) {
		if (t.status === "deleted") continue; // a deleted task's own edges are history (the ledger leaves them)
		for (const d of Array.isArray(t.blockedBy) ? (t.blockedBy as number[]) : []) {
			if (ids.has(t.id as number) === ids.has(d)) continue;
			if (live(t) && live(byId.get(d))) open.push([t.id as number, d]);
			else settled++;
		}
	}
	return { open, settled };
}

/** The folders the moved tasks target (each one's `metadata.cwd` and the paths its anchor names, as the topic gate reads them), with the task that names each. */
export const forkTargets = (tasks: readonly Json[], cwd: string) => tasks.flatMap((t) => taskTargets(t, cwd).map((path) => ({ task: t, path })));
/** The default repos of a fork's topic: the repository of the folder its main opens in, then those the moved tasks target. */
export function forkRepos(tasks: readonly Json[], cwd: string): string[] {
	const out: string[] = [];
	for (const p of [cwd, ...forkTargets(tasks, cwd).map((t) => t.path)]) {
		const r = repoAt(p)?.repo ?? (p === cwd ? p : undefined);
		if (r && !out.includes(r) && out.length < 8) out.push(r);
	}
	return out;
}
/** What a topic misses of the moved tasks: one line per task with a target outside it (its repository's name and folder), or none. */
export function uncovered(topic: Pick<Topic, "repos">, tasks: readonly Json[], cwd: string): string | undefined {
	const miss = forkTargets(tasks, cwd).filter((t) => repoAt(t.path) && !topicCovers(topic, t.path));
	const lines = [...new Map(miss.map((m) => [`${m.task.id as number}`, `todo #${m.task.id as number} «${clean(m.task.subject, 60)}» (${entryName(m.path)})`])).values()];
	return lines.length ? lines.join(", ") : undefined;
}

/** The checks of `boss_open_main` with `fork` (opener.ts), before anything opens: the record, its source as the sender, and a topic that covers every moved todo. The plan, or the refusal in words. */
export function forkPlan(stateDir: string | undefined, id: string, sender: string, given: TopicInput | undefined): { fork: Fork; topic: TopicInput; tasks: Json[] } | { refusal: string } {
	const fork = stateDir ? readFork(forksDir(stateDir), id) : undefined;
	if (!fork) return { refusal: `No fork ${JSON.stringify(id).slice(0, 80)} is recorded on this computer: open it with the fork id its sb request names` };
	if (fork.source.id !== sender) return { refusal: `fork ${id.slice(0, 8)} belongs to main ${fork.source.name} (session ${fork.source.id}): give it as the sender` };
	if (fork.step === "imported") return { refusal: `fork ${id.slice(0, 8)} is done: main ${id} imported its todos` };
	if (stepAt(fork.step) < stepAt("moved") || !fork.movePath) return { refusal: `fork ${id.slice(0, 8)} has not moved its todos yet: its main calls boss_fork again` };
	let isDir = false;
	try { isDir = statSync(fork.source.cwd).isDirectory(); } catch { /* gone */ }
	if (!isDir) return { refusal: `the folder of fork ${id.slice(0, 8)} (${fork.source.cwd}) is gone, so its main has nowhere to open` };
	let tasks: Json[];
	try { tasks = ((JSON.parse(readFileSync(fork.movePath, "utf8")) as { tasks?: unknown }).tasks as Json[]).filter(isObject); } catch (error) { return { refusal: `the move file of fork ${id.slice(0, 8)} cannot be read (${(error as Error).message}): its main calls boss_fork again to rebuild it` }; }
	const topic = given ?? fork.topic;
	try {
		const parts = checkTopic({ name: topic.name ?? fork.topic.name, scope: topic.scope ?? fork.topic.scope, repos: topic.repos ?? fork.topic.repos }), miss = uncovered(parts, tasks, fork.source.cwd);
		if (miss) return { refusal: `The topic «${parts.name}» does not cover ${miss}, which fork ${id.slice(0, 8)} moves: its main's topic gate would refuse them. Give a topic whose repos cover them` };
		return { fork, topic: parts, tasks };
	} catch (error) {
		return { refusal: (error as Error).message };
	}
}

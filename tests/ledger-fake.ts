import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Agent } from "./fakes.ts";
import { HANDOVER, handover } from "./handover-fake.ts";

// pi-todo-ledger 0.12.0 as its public contract describes it (CONTRACT.md: snapshot entries, `todo:changed`, change guards with the `imports` and `moves` opt-ins, "Move selected tasks"), for a session of the fake world
// (fakes.ts): its `todo` tool creates, updates, moves and imports, asks every registered guard before it commits, writes a `todo/v1` entry and emits `todo:changed`. A move tombstones the batch (`moved`), publishes
// `<moves>/<moveId>.json` (`todo/move-v1`) and answers its path in `details.movePath`; the same ids and destination again rebuild the file without a second move. An append import takes the file only in its
// destination, appends the tasks in source id order from `nextId` with `blockedBy` remapped, keeps each uid, records `origin` and `receivedMoves`, and answers a second import of the same batch with no write.

type Json = Record<string, unknown>;
export interface Task { id: number; uid?: string; subject: string; status: "pending" | "in_progress" | "completed" | "deleted"; description?: string; anchor?: string; owner?: string; blockedBy?: number[]; metadata?: Json; handedOver?: { to: string; receipt: string; line: string; at: string }; settled?: { link: string; line: string; at: string }[]; returned?: { link: string; reason: string; at: string }[]; source?: string; origin?: { session: string; id?: number }; moved?: { moveId: string; from: string; to: string; at: string; status: Exclude<Task["status"], "deleted"> } }
interface Guard { check(change: Json): unknown; imports: boolean; moves: boolean }
export interface Ledger { state: { tasks: Task[]; nextId: number; receivedMoves: string[] }; guards: Map<string, Guard>; changes: Json[]; moves: string; files(): string[]; /** A write of the ledger itself (its hand-over events), which asks no guard. */ commit(tasks: Task[]): void }

const B32 = "abcdefghijklmnopqrstuvwxyz234567";
const uid = () => `t_${Array.from({ length: 10 }, () => B32[Math.floor(Math.random() * 32)]).join("")}`;
const ok = (text: string, details: Json) => ({ content: [{ type: "text", text }], details });
const refuse = (message: string, details: Json) => ({ content: [{ type: "text", text: `Error: ${message}` }], details: { ...details, error: message }, isError: true });

/** Gives `agent` the ledger's `todo` tool; `moves` is the folder of its move files (the ledger's `<agent dir>/todo-ledger/moves`). Call before `agent.start()`. */
export function attachLedger(agent: Pick<Agent, "id" | "on" | "emit" | "tools"> & { entries: Pick<Agent["entries"], "push"> }, moves: string): Ledger {
	const guards = new Map<string, Guard>(), changes: Json[] = [];
	const state = { tasks: [] as Task[], nextId: 1, receivedMoves: [] as string[] };
	agent.on("todo:guard", (p) => {
		const g = p as Json | null;
		if (g && g.v === 1 && typeof g.id === "string" && typeof g.check === "function") guards.set(g.id, { check: g.check as Guard["check"], imports: g.imports === true, moves: g.moves === true });
	});
	agent.emit("todo:ready", { v: 1 }); // the extensions registered before this listened: they register again on todo:ready
	const details = (action: string, params: Json, extra: Json = {}) => ({ action, params: structuredClone(params), tasks: structuredClone(state.tasks), nextId: state.nextId, ...extra });
	/** Every guard on the change, in registration order; the first refusal is the call's (CONTRACT.md §4), and a move or an import first needs every guard's opt-in. */
	async function guarded(change: Json): Promise<string | undefined> {
		const optIn = change.op === "move" ? "moves" : (change.params as Json).action === "import" ? "imports" : undefined;
		if (optIn) for (const [id, g] of guards) if (!g[optIn]) return `guard ${id} refused: guard does not accept ${optIn}`;
		changes.push(structuredClone(change));
		for (const [id, g] of guards) {
			let reason: unknown;
			try { reason = await g.check(structuredClone(change)); } catch (error) { reason = `guard threw: ${(error as Error).message}`; }
			if (typeof reason === "string" && reason) return `guard ${id} refused: ${reason}`;
		}
		return undefined;
	}
	const commit = (tasks: Task[], nextId = state.nextId, received = state.receivedMoves) => {
		Object.assign(state, { tasks, nextId, receivedMoves: received });
		agent.entries.push({ customType: "todo/v1", data: { v: 1, sessionId: agent.id, tasks: structuredClone(tasks), nextId, ...(received.length ? { receivedMoves: [...received] } : {}) } });
		agent.emit("todo:changed", { v: 1, sessionId: agent.id, tasks: structuredClone(tasks) });
	};
	// A write of these asks no guard, and one that changes nothing writes nothing.
	for (const event of HANDOVER) agent.on(event, (p) => {
		const req = p as Json;
		if (req?.v !== 1 || req.sessionId !== agent.id || req.out !== undefined) return;
		const { reply, next } = handover(state, event, req, uid());
		if (next) commit(next.tasks, next.nextId);
		req.out = Promise.resolve(reply);
	});
	const publish = (file: Json) => {
		mkdirSync(moves, { recursive: true });
		const path = join(moves, `${file.moveId}.json`), temp = join(moves, `.${randomUUID()}.tmp`);
		writeFileSync(temp, JSON.stringify(file), { mode: 0o600 });
		renameSync(temp, path);
		return path;
	};
	const fileOf = (batch: Task[]) => ({ kind: "todo/move-v1", moveId: batch[0]!.moved!.moveId, from: batch[0]!.moved!.from, to: batch[0]!.moved!.to, tasks: batch.map(({ moved, ...t }) => ({ ...t, status: moved!.status })) });

	async function execute(_id: string, params: Json, _signal: unknown, _update: unknown, ctx: { cwd?: string }) {
		const action = params.action as string, before = structuredClone(state.tasks);
		if (action === "create") {
			const items = (Array.isArray(params.tasks) ? params.tasks : [params]) as Json[];
			const made = items.map((t, i): Task => ({ id: state.nextId + i, uid: uid(), subject: String(t.subject), status: "pending", ...(t.description ? { description: String(t.description) } : {}), ...(t.anchor ? { anchor: String(t.anchor) } : {}), ...(t.owner ? { owner: String(t.owner) } : {}), ...(Array.isArray(t.blockedBy) ? { blockedBy: t.blockedBy as number[] } : {}), ...(t.metadata ? { metadata: structuredClone(t.metadata as Json) } : {}) }));
			const after = [...before, ...made], refused = await guarded({ op: "create", params, before, after, sessionId: agent.id, cwd: ctx.cwd ?? "" });
			if (refused) return refuse(refused, details(action, params));
			commit(after, state.nextId + made.length);
			return ok(made.map((t) => `Created #${t.id}: ${t.subject}`).join("\n"), details(action, params));
		}
		if (action === "update") {
			const after = structuredClone(before), task = after.find((t) => t.id === params.id);
			if (!task || task.moved) return refuse(task ? `#${task.id} was moved` : `#${String(params.id)} not found`, details(action, params));
			if (typeof params.status === "string") task.status = params.status as Task["status"];
			if (typeof params.owner === "string") task.owner = params.owner;
			if (params.metadata && typeof params.metadata === "object") task.metadata = { ...task.metadata, ...(params.metadata as Json) };
			const refused = await guarded({ op: "update", params, before, after, sessionId: agent.id, cwd: ctx.cwd ?? "" });
			if (refused) return refuse(refused, details(action, params));
			commit(after);
			return ok(`Updated #${task.id}`, details(action, params));
		}
		if (action === "delete") {
			const after = before.map((t) => (t.id === params.id ? { ...t, status: "deleted" as const } : t)), refused = await guarded({ op: "delete", params, before, after, sessionId: agent.id, cwd: ctx.cwd ?? "" });
			if (refused) return refuse(refused, details(action, params));
			commit(after);
			return ok(`Deleted #${String(params.id)}`, details(action, params));
		}
		if (action === "move") {
			const ids = params.ids as number[], to = params.to as string, selected = new Set(ids);
			const batch = before.filter((t) => selected.has(t.id)).sort((a, b) => a.id - b.id);
			if (batch.length !== ids.length) return refuse("move id not found or ambiguous", details(action, params));
			const prior = batch.find((t) => t.moved)?.moved;
			if (prior) {
				if (prior.to !== to || !batch.every((t) => t.moved?.moveId === prior.moveId)) return refuse("task already moved; only the original full batch and destination can recover its file", details(action, params));
				return ok(`Already moved; import with append:true from ${JSON.stringify(publish(fileOf(batch)))}`, details(action, params, { movePath: join(moves, `${prior.moveId}.json`) }));
			}
			if (batch.some((t) => t.status === "deleted")) return refuse("cannot move a deleted task", details(action, params));
			const moveId = randomUUID(), at = new Date().toISOString();
			let after: Task[];
			try {
				after = before.map((t) => {
					if (t.status === "deleted") return t;
					const moving = selected.has(t.id), crossing = t.blockedBy?.filter((dep) => selected.has(dep) !== moving);
					let next: Task = t;
					if (crossing?.length) {
						if (params.dropBlockers !== true) throw new Error(`#${t.id} blockedBy #${crossing[0]} crosses the move; include both ends or pass dropBlockers`);
						next = { ...t, blockedBy: t.blockedBy!.filter((dep) => selected.has(dep) === moving) };
						if (!next.blockedBy!.length) delete next.blockedBy;
					}
					return moving ? { ...next, status: "deleted" as const, moved: { moveId, from: agent.id, to, at, status: t.status as Exclude<Task["status"], "deleted"> } } : next;
				});
			} catch (error) {
				return refuse((error as Error).message, details(action, params));
			}
			const refused = await guarded({ op: "move", params, before, after, sessionId: agent.id, cwd: ctx.cwd ?? "" });
			if (refused) return refuse(refused, details(action, params));
			commit(after);
			const path = publish(fileOf(after.filter((t) => selected.has(t.id)).sort((a, b) => a.id - b.id)));
			return ok(`Moved ${ids.map((i) => `#${i}`).join(", ")}; import with append:true from ${JSON.stringify(path)}`, details(action, params, { movePath: path }));
		}
		if (action === "import" && params.append === true) {
			let file: { kind: string; moveId: string; from: string; to: string; tasks: Task[] };
			try { file = JSON.parse(readFileSync(resolve(ctx.cwd ?? "/", String(params.path)), "utf8")); } catch (error) { return refuse((error as Error).message, details(action, params)); }
			if (file.kind !== "todo/move-v1" || file.to !== agent.id || file.from === agent.id) return refuse("move destination does not match this session or equals its source", details(action, params));
			if (state.receivedMoves.includes(file.moveId)) return ok(`Move ${file.moveId} already imported`, details(action, params));
			const batch = [...file.tasks].sort((a, b) => a.id - b.id), map = new Map(batch.map((t, i) => [t.id, state.nextId + i]));
			const added = batch.map((t): Task => ({ ...t, id: map.get(t.id)!, origin: { session: file.from, id: t.id }, ...(t.blockedBy ? { blockedBy: t.blockedBy.map((d) => map.get(d)!) } : {}) }));
			const after = [...before, ...added], refused = await guarded({ op: "create", params, before, after, sessionId: agent.id, cwd: ctx.cwd ?? "" });
			if (refused) return refuse(refused, details(action, params));
			commit(after, state.nextId + added.length, [...state.receivedMoves, file.moveId]);
			return ok([`Appended ${added.length} tasks`, ...added.map((t) => `Created #${t.id}: ${t.subject} (${t.status})`)].join("\n"), details(action, params));
		}
		// The flow tool's append, as its guards see it (pi-todo-ledger src/flow/tool.ts: an `import` with `flow`, appending to a list that need not be empty); the fake takes it through `todo` with `flow` and `tasks`.
		if (action === "import" && typeof params.flow === "string") {
			const made = ((params.tasks ?? []) as Json[]).map((t, i): Task => ({ id: state.nextId + i, uid: uid(), subject: String(t.subject), status: "pending" }));
			const after = [...before, ...made], refused = await guarded({ op: "create", params, before, after, sessionId: agent.id, cwd: ctx.cwd ?? "" });
			if (refused) return refuse(refused, details(action, params));
			commit(after, state.nextId + made.length);
			return ok(`flow ${params.flow}: appended ${made.length}`, details(action, params));
		}
		// Import into an empty list (CONTRACT §1): a snapshot file by `path`, or the newest `todo/v1` entry of a session file by `session`; `origin.session` from the snapshot's `sessionId`.
		if (action === "import" && (typeof params.path === "string" || typeof params.session === "string")) {
			let snap: { tasks: Task[]; nextId: number; sessionId?: string } | undefined;
			try {
				if (typeof params.path === "string") snap = JSON.parse(readFileSync(resolve(ctx.cwd ?? "/", params.path), "utf8"));
				else snap = readFileSync(String(params.session), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Json).filter((e) => e.type === "custom" && e.customType === "todo/v1").map((e) => e.data as typeof snap).at(-1);
			} catch (error) { return refuse((error as Error).message, details(action, params)); }
			if (!snap) return refuse("no todo/v1 snapshot in that session", details(action, params));
			if (before.length) return refuse("import requires an empty list", details(action, params));
			const after = snap.tasks.map((t) => (snap!.sessionId ? { ...t, origin: { session: snap!.sessionId } } : t)) as Task[], refused = await guarded({ op: "create", params, before, after, sessionId: agent.id, cwd: ctx.cwd ?? "" });
			if (refused) return refuse(refused, details(action, params));
			commit(after, snap.nextId);
			return ok(`Imported ${after.length} tasks`, details(action, params));
		}
		// A clear (CONTRACT.md: `tasks: []`, guarded like any change).
		if (action === "clear") {
			const refused = await guarded({ op: "clear", params, before, after: [], sessionId: agent.id, cwd: ctx.cwd ?? "" });
			if (refused) return refuse(refused, details(action, params));
			commit([]);
			return ok("Cleared", details(action, params));
		}
		if (action === "list") return ok(state.tasks.map((t) => `#${t.id} ${t.subject} (${t.status})`).join("\n") || "No tasks", details(action, params));
		return refuse(`the fake ledger does not ${action}`, details(action, params));
	}
	agent.tools.set("todo", { name: "todo", label: "todo", description: "pi-todo-ledger (fake)", parameters: {} as never, execute: execute as never } as never);
	const files = () => { try { return readdirSync(moves).filter((n) => n.endsWith(".json")); } catch { return []; } };
	return { state, guards, changes, moves, files, commit };
}

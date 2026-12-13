import { isAbsolute, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { storeDirFor } from "@weihung1017/work-store";
import { childLine, type LiveFacts } from "../fork.ts";
import { liveFacts } from "../forkmain.ts";
import type { Kit } from "../state.ts";
import { deltaFields, UID } from "../todo/fields.ts";
import { ledgerOfBranch, type Snapshot } from "../todo/replay.ts";
import { destination, destinationUid, digest, existing, metadata, saveBacklog, type Task, verified } from "./backlogstore.ts";
import { parseLinks } from "./links.ts";
import { planBatch } from "./movewaits.ts";
import { poolKey, storeOf } from "./store.ts";
import { timeBlocked, untilOf } from "./timeblock.ts";

const open = (t: Task) => t.status === "pending" || t.status === "in_progress";
const deps = (t: Task) => (t.blockedBy ?? []) as number[];
const moved = (t: Task) => t.moved as { moveId: string; from: string; to: string; status: string } | undefined;
const line = (value: string) => value.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").slice(0, 240);

/** A move can have committed before an error or restart. Reconstruct just that batch; the ledger
 * checks the live tombstones against its journal when we retry. Never treat an empty list as success. */
function source(snapshot: Snapshot, session: string) {
	const { tasks } = snapshot;
	const prior = tasks.some(open) ? undefined : tasks.map(moved).findLast(m => m?.from === session && m.to.startsWith("backlog-"));
	if (!prior) return { tasks, prior };
	return { prior, tasks: tasks.map(t => {
		if (moved(t)?.moveId !== prior.moveId) return t;
		const { moved: _m, ...rest } = t;
		return { ...rest, status: moved(t)!.status };
	}) };
}

function candidates(tasks: Task[], session: string, project: string, now: number, facts: LiveFacts, retry: boolean) {
	const batch = tasks.filter(open).sort((a, b) => a.id - b.id), ids = new Map(batch.map(t => [t.id, t])), targets = new Map<string, Task>(), blockers: string[] = [];
	let expires = Infinity;
	if (!batch.length) blockers.push("no waiting todos to pause; use ordinary boss_wrap for a finished list");
	const uids = new Set<string>();
	for (const t of tasks) {
		if (typeof t.uid === "string" && uids.has(t.uid)) blockers.push(`#${t.id}: duplicate todo uid`);
		if (typeof t.uid === "string") uids.add(t.uid);
		if (t.status !== "deleted") for (const d of deps(t)) if (ids.has(t.id) !== ids.has(d)) {
			blockers.push(`#${t.id} depends on #${d} outside the move. Resolve the dependency first; remove only a settled edge after recording it in the task history`);
		}
		if (!open(t)) continue;
		targets.set(`todo:${t.uid}`, t); targets.set(`todo:${session.slice(0, 8)}#${t.id}`, t);
	}
	const rows = batch.map(t => {
		const m = metadata(t), wait = m.waitsOn, until = untilOf(m.until), parsed = parseLinks(wait), why = childLine(t, facts);
		const block = (reason: string) => blockers.push(`#${t.id}: ${reason}`);
		if (typeof t.uid !== "string" || !UID.test(t.uid) || !t.subject.trim()) block("needs a stable todo uid and subject");
		if (m.pool !== undefined || (t.origin as { session?: string } | undefined)?.session?.startsWith("pool:")) block("pool claims stay with their holder; check the claim first");
		if (m.sb !== undefined || m.train !== undefined) block("train work stays in its ledger");
		if (m.reach !== undefined || m.dispatch !== undefined || t.reach !== undefined) block("restricted reach cannot be widened to the local board");
		if (m.cwd !== undefined && (typeof m.cwd !== "string" || !isAbsolute(m.cwd) || poolKey(m.cwd).project !== project)) block("work folder is not in this project; check its destination");
		if (why && !retry) block(why);
		if (parsed === "invalid" || (wait !== undefined && (typeof wait !== "string" || !wait.trim())) || (m.until !== undefined && until === undefined)) block("invalid wait or deadline; correct it first");
		if (!retry && !wait && !deps(t).some(id => ids.has(id))) {
			if (!timeBlocked(until, now)) block("ready work is not paused; finish it first");
			else expires = Math.min(expires, until!);
		}
		const needs = new Set(deps(t)), links = parsed && parsed !== "invalid" ? parsed.links : [];
		const waits = links.flatMap(token => {
			const target = targets.get(token);
			if (!target) return [token];
			needs.add(target.id); return [];
		});
		for (const id of needs) {
			const dependency = ids.get(id);
			if (dependency) waits.push(`item:${destinationUid(session, dependency)}`);
		}
		const reason = [wait, until !== undefined && `until ${m.until}`, ...deps(t).map(id => `after #${id}`)].filter(Boolean).join("; ");
		return { ...destination(project, session, t, waits, reason), blockedBy: [...needs] };
	});
	const { order } = planBatch(rows);
	return { rows: order.map(i => rows[i]!), blockers, expires };
}

interface MoveRequest {
	v: 1; sessionId: string; ids: number[]; to: string; expected: Task[];
	out?: Promise<{ ok: true; movePath: string } | { ok: false; refusal: string }>;
}
export async function backlogPlan(kit: Kit, session: string, cwd: string, summary: string) {
	const { pi, s, cfg } = kit, capability: { v: 1; sessionId: string; out?: true } = { v: 1, sessionId: session };
	pi.events?.emit("todo:move-capable", capability);
	if (capability.out !== true) throw new Error("pi-todo-ledger with todo:move is required; update and reload it first");
	if (!s.file || !session || s.isTrain || (!s.trainSettled && s.trainSign)) throw new Error("a persisted main session outside a train is required");
	const facts = await liveFacts(kit), snapshot = structuredClone(ledgerOfBranch(s.branch()));
	if (!snapshot || snapshot.parent || snapshot.sessionId !== session || new Set(snapshot.tasks.map(t => t.id)).size !== snapshot.tasks.length
		|| snapshot.tasks.some(t => !deltaFields(t) || !Number.isSafeInteger(t.id) || t.id >= snapshot.nextId)) throw new Error("cannot verify this session's todo ledger");
	const { root: project, dir, key } = storeDirFor(cwd), store = storeOf(project), info = store.info();
	if (info && (info.root !== project || info.key !== key)) throw new Error("local work store belongs to another project");
	const { tasks, prior } = source(snapshot, session);
	const token = digest(["sb-backlog-v1", session, project, dir, resolve(cwd), summary, { ...snapshot, tasks }]).toString("hex");
	const to = `backlog-${token}`;
	if (prior && prior.to !== to) throw new Error("stale backlog recovery: retry the original summary in the original session and project");
	const { rows, blockers, expires } = candidates(tasks, session, project, cfg.now(), facts, !!prior);
	const lines = rows.map(row => {
		const got = existing(store, row);
		if (!got && prior) blockers.push(`#${row.id}: moved but the backlog record is missing; recover it from the ledger before closing`);
		return `#${row.id} → ${got ? `${got.alias} ` : ""}${row.record.uid}: ${line(row.record.local.title)} — ${line(row.reason)}`;
	});
	const preview = [`Local ttt backlog in ${line(project)} (no dispatch or remote ticket):`, ...lines].join("\n");
	if (Buffer.byteLength(preview) > 40_000) blockers.push("too many todos to confirm in one preview");
	const check = () => {
		if (cfg.now() >= expires || !isDeepStrictEqual(snapshot, ledgerOfBranch(s.branch())) || storeDirFor(cwd).dir !== dir) throw new Error("stale backlog preview; preview again");
	};
	return { token, preview, blockers, async apply() {
		check();
		if (blockers.length) throw new Error(blockers.join("; "));
		if (!prior) saveBacklog(store, project, rows);
		verified(store, rows);
		check();
		const req: MoveRequest = { v: 1, sessionId: session, expected: snapshot.tasks, ids: rows.map(r => r.id).sort((a, b) => a - b), to };
		pi.events.emit("todo:move", req);
		const result = await req.out;
		if (!result?.ok || !result.movePath) throw new Error(`Local backlog saved; ledger move not confirmed: ${result && !result.ok ? result.refusal : "no receipt"}. Retry the same call.`);
		const after = structuredClone(ledgerOfBranch(s.branch()));
		if (!after || after.sessionId !== session || !isDeepStrictEqual(source(after, session).tasks, tasks)
			|| !rows.every(({ id }) => { const t = after.tasks.find(x => x.id === id); return t?.status === "deleted" && moved(t)?.to === to && moved(t)?.from === session; })) throw new Error("ledger did not confirm the exact backlog move; inspect the source before retrying");
		return () => {
			if (!isDeepStrictEqual(after, ledgerOfBranch(s.branch())) || storeDirFor(cwd).dir !== dir) throw new Error("ledger or backlog destination changed after move");
			return `Paused in local ttt backlog: ${verified(store, rows).join(", ")}.`;
		};
	} };
}

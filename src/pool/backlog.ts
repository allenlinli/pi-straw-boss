import { isAbsolute, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { storeDirFor } from "@weihung1017/work-store";
import { childLine, type LiveFacts } from "../fork.ts";
import { liveFacts } from "../forkmain.ts";
import type { Kit } from "../state.ts";
import { snapshotOfBranch } from "../todo.ts";
import { deltaFields, UID } from "../todo/fields.ts";
import { ledgerOfBranch, type Snapshot, TODO_DELTA, TODO_V1 } from "../todo/replay.ts";
import { moveBacklog, open, source } from "./backlogmove.ts";
import { destination, destinationUid, digest, existing, metadata, saveBacklog, type Task, verified } from "./backlogstore.ts";
import { parseLinks } from "./links.ts";
import { planBatch } from "./movewaits.ts";
import { poolKey, storeOf } from "./store.ts";
import { timeBlocked, untilOf } from "./timeblock.ts";
import { checkObligations } from "./wrapobligations.ts";

export type WrapMode = "save" | "leave";
const deps = (t: Task) => (t.blockedBy ?? []) as number[];
const line = (value: string) => value.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").slice(0, 240);

function eligibility(tasks: Task[], project: string, facts: LiveFacts, mode?: WrapMode) {
	const blockers: string[] = [], uids = new Set<string>();
	for (const t of tasks) {
		const block = (reason: string) => blockers.push(`#${t.id}: ${reason}`);
		if (typeof t.uid === "string" && uids.has(t.uid)) block("duplicate todo uid");
		if (typeof t.uid === "string") uids.add(t.uid);
		if (!open(t)) continue;
		const m = metadata(t), why = childLine(t, facts);
		if (typeof t.uid !== "string" || !UID.test(t.uid) || !t.subject.trim()) block("needs a stable todo uid and subject");
		if (m.pool !== undefined || (t.origin as { session?: string } | undefined)?.session?.startsWith("pool:")) block("pool claims stay with their holder; check the claim first");
		if (m.sb !== undefined || m.train !== undefined) block("train work stays in its ledger");
		if (m.reach !== undefined || m.dispatch !== undefined || t.reach !== undefined || t.dispatch !== undefined) block("dispatch or restricted reach cannot be set aside");
		if (mode && (m.handoff !== undefined || m.ticket !== undefined)) block("resolve the external ticket or handoff first");
		const bound = mode ? m.boundBranch as { worktree?: unknown; repo?: unknown } | undefined : undefined;
		for (const cwd of [m.cwd, bound?.worktree, bound?.repo]) {
			if (cwd !== undefined && (typeof cwd !== "string" || !isAbsolute(cwd) || poolKey(cwd).project !== project)) block("work folder is not in this project; check its destination");
		}
		if (why) block(why);
	}
	return blockers;
}

function candidates(tasks: Task[], session: string, project: string, now: number, waitingOnly: boolean) {
	const batch = tasks.filter(open).sort((a, b) => a.id - b.id), ids = new Map(batch.map(t => [t.id, t])), targets = new Map<string, Task>(), blockers: string[] = [];
	let expires = Infinity;
	if (!batch.length) blockers.push("no waiting todos to pause; use ordinary boss_wrap for a finished list");
	for (const t of tasks) {
		if (t.status !== "deleted") for (const d of deps(t)) if (ids.has(t.id) !== ids.has(d)) {
			blockers.push(`#${t.id} depends on #${d} outside the move. Resolve the dependency first; remove only a settled edge after recording it in the task history`);
		}
		if (!open(t)) continue;
		targets.set(`todo:${t.uid}`, t); targets.set(`todo:${session.slice(0, 8)}#${t.id}`, t);
	}
	const rows = batch.map(t => {
		const m = metadata(t), wait = m.waitsOn, until = untilOf(m.until), parsed = parseLinks(wait);
		const block = (reason: string) => blockers.push(`#${t.id}: ${reason}`);
		if (parsed === "invalid" || (wait !== undefined && (typeof wait !== "string" || !wait.trim())) || (m.until !== undefined && until === undefined)) block("invalid wait or deadline; correct it first");
		if (waitingOnly && !wait && !deps(t).some(id => ids.has(id))) {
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

/** Before a session's first edit there is no checkpoint. Only the Ledger's own empty restore
 * can vouch for that case, and never over an unreadable checkpoint or a legacy list. */
export function wrapReader({ pi, s }: Kit) {
	let empty: string | undefined;
	pi.events?.on("todo:changed", raw => {
		const e = raw as { v?: number; sessionId?: string; tasks?: unknown[] } | undefined;
		empty = e?.v === 1 && Array.isArray(e.tasks) && !e.tasks.length ? e.sessionId : undefined;
	});
	return (session: string): Snapshot | undefined => {
		const branch = s.branch(), current = ledgerOfBranch(branch);
		if (current || empty !== session || snapshotOfBranch(branch)) return current;
		if (branch.some(raw => {
			const e = raw as { type?: string; customType?: string } | undefined;
			return e?.type === "custom" && [TODO_V1, TODO_DELTA, "rpiv-todo-state"].includes(e.customType ?? "");
		})) return;
		return { v: 1, tasks: [], sessionId: session, nextId: 1 };
	};
}

export async function backlogPlan(kit: Kit, session: string, cwd: string, summary: string | undefined, mode: WrapMode | undefined, read: ReturnType<typeof wrapReader>) {
	const { pi, s, cfg } = kit;
	if (!s.file || !session || s.isTrain || (!s.trainSettled && s.trainSign)) throw new Error("a persisted main session outside a train is required");
	const facts = await liveFacts(kit), snapshot = structuredClone(read(session));
	if (!snapshot || snapshot.parent || snapshot.sessionId !== session || new Set(snapshot.tasks.map(t => t.id)).size !== snapshot.tasks.length
		|| snapshot.tasks.some(t => !deltaFields(t) || !Number.isSafeInteger(t.id) || t.id >= snapshot.nextId)) throw new Error("cannot verify this session's todo ledger");
	const { root: project, dir, key } = storeDirFor(cwd), store = storeOf(project);
	const location = () => {
		const info = store.info();
		if (storeDirFor(cwd).dir !== dir || (info && (info.root !== project || info.key !== key))) throw new Error("local work store belongs to another project");
	};
	location();
	const prefix = mode ? "backlog-save-" : "backlog-";
	const { tasks, prior } = source(snapshot, session, prefix, s.branch());
	if (mode === "leave" && prior) throw new Error("A backlog save already committed. Retry save with the original summary to verify and report it before closing.");
	const batch = tasks.filter(open), count = batch.length;
	const disposition = `${mode === "leave" ? "Leave in this conversation" : "Save to local ttt backlog"}: ${count} unfinished ${count === 1 ? "todo" : "todos"}.`;
	const text = mode ? [summary, disposition].filter(Boolean).join("\n") : summary!;
	const token = digest([mode ?? "sb-backlog-v1", session, project, dir, resolve(cwd), summary ?? disposition, { ...snapshot, tasks }]).toString("hex");
	const to = `${prefix}${token}`;
	if (prior && prior.to !== to) throw new Error("stale backlog recovery: retry the original summary in the original session and project");
	if (mode) checkObligations(kit, session);
	const blockers = eligibility(tasks, project, facts, mode);
	const check = () => {
		location();
		if (!isDeepStrictEqual(snapshot, read(session))) throw new Error("stale backlog preview; preview again");
		if (mode) checkObligations(kit, session);
	};
	if (mode && (mode === "leave" || !count)) {
		const unchanged = () => {
			check();
			for (const t of batch) {
				const uid = destinationUid(session, t);
				if (store.get(uid, { archived: true, reach: true }) || store.tombs().has(uid)) throw new Error(`#${t.id}: partial backlog transfer at ${uid}; recover the save before leaving`);
			}
			return "";
		};
		unchanged();
		const preview = batch.map(t => `#${t.id}: ${line(t.subject)}`).join("\n");
		return { token, text, preview, blockers, check, moving: false, async apply() { unchanged(); return { receipt: unchanged, reportedSave: undefined }; } };
	}
	const capability: { v: 1; sessionId: string; out?: true } = { v: 1, sessionId: session };
	pi.events?.emit("todo:move-capable", capability);
	if (capability.out !== true) throw new Error("pi-todo-ledger with todo:move is required; update and reload it first");
	const plan = candidates(tasks, session, project, cfg.now(), !mode && !prior), { rows, expires } = plan;
	blockers.push(...plan.blockers);
	const lines = rows.map(row => {
		const got = existing(store, row);
		if (!got && prior) blockers.push(`#${row.id}: moved but the backlog record is missing; recover it from the ledger before closing`);
		return `#${row.id} → ${got ? `${got.alias} ` : ""}${row.record.uid}: ${line(row.record.local.title)}${row.reason ? ` — ${line(row.reason)}` : ""}`;
	});
	const preview = [`Local ttt backlog in ${line(project)} (no dispatch or remote ticket):`, ...lines].join("\n");
	if (!mode && Buffer.byteLength(preview) > 40_000) blockers.push("too many todos to confirm in one preview");
	return { token, text, preview, blockers, check, moving: true, async apply() {
		check();
		if (cfg.now() >= expires) throw new Error("stale backlog preview; preview again");
		if (blockers.length) throw new Error(blockers.join("; "));
		if (!prior) saveBacklog(store, project, rows);
		verified(store, rows);
		check();
		const { after, reportedSave } = await moveBacklog(kit, snapshot, tasks, session, to).catch((error: Error) => {
			throw new Error(`Local backlog saved (${count}); ${error.message}. Retry the same call.`);
		});
		const receipt = () => {
			location();
			if (!isDeepStrictEqual(after, ledgerOfBranch(s.branch()))) throw new Error("ledger or backlog destination changed after move");
			const ids = verified(store, rows);
			return mode ? `Saved in local ttt backlog: ${count}${count <= 20 ? ` (${ids.join(", ")})` : ""}.` : `Paused in local ttt backlog: ${ids.join(", ")}.`;
		};
		return { receipt, reportedSave: mode === "save" ? reportedSave : undefined };
	} };
}

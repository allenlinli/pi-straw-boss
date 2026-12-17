import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { NewRecord, Store, WorkRecord } from "@weihung1017/work-store";
import { isTier } from "../priority.ts";
import type { Snapshot } from "../todo/replay.ts";
import { poolTaskOf } from "./post.ts";
import { taskWaits } from "./waits.ts";

export type Task = Snapshot["tasks"][number];
export interface Destination { id: number; record: NewRecord & { uid: string }; reason: string }
export const metadata = (task: Task) => (task.metadata ?? {}) as Record<string, unknown>;

/** Object key order is not stable across a ledger replay. Array order (including evidence) is significant. */
export const digest = (data: unknown) => createHash("sha256").update(JSON.stringify(data, (_, value: unknown) =>
	value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) : value)).digest();
/** A change to the task must conflict with the partial copy, not mint a new uid. */
export const destinationUid = (session: string, task: Task) => `p_${[...digest(["sb-backlog-v1", session, task.uid]).subarray(0, 10)].map(b => "abcdefghijklmnopqrstuvwxyz234567"[b % 32]).join("")}`;

/** The local board reads title and body. Keep the exact ledger row separate from the pool projection:
 * a deliberate later unshelve must not reintroduce old numeric blockers or the original todo links. */
export function destination(project: string, session: string, task: Task, waits: string[], reason: string): Destination {
	const m = metadata(task), { task: copy, until } = taskWaits(poolTaskOf(task));
	const next = [m.next, m.nextStep, task.activeForm, task.subject].find(x => typeof x === "string" && x.trim());
	const body = [task.description, reason && `Waiting: ${reason}`, `Next: ${next}`, `Source: ${session} #${task.id} (${task.uid})`].filter(Boolean).join("\n\n");
	const record = {
		uid: destinationUid(session, task), by: { session },
		local: {
			state: "backlog" as const, title: task.subject, body,
			...(typeof task.anchor === "string" && { check: task.anchor }), ...(typeof task.points === "number" && { points: task.points }),
			...(isTier(m.priority) && { priority: m.priority }), ...(typeof m.cwd === "string" && { cwd: m.cwd }),
			...(waits.length && { waits: [...new Set(waits)] }), ...(until !== undefined && { until: new Date(until).toISOString() }),
		},
		ext: { sb: { task: copy, backlog: { v: 1, session, project, task } } },
	};
	return { id: task.id, record, reason };
}

/** Never update a record. The generated alias, timestamps and create log belong to the store. */
function matches(row: WorkRecord, planned: Destination["record"]) {
	const { log, ...local } = row.local;
	return !row.remote && row.uid === planned.uid && isDeepStrictEqual(row.by, planned.by)
		&& isDeepStrictEqual(row.ext, planned.ext) && isDeepStrictEqual(local, planned.local)
		&& log?.length === 1 && log[0]?.what === "created" && log[0].by === "pool";
}
export function existing(store: Store, { id, record }: Destination) {
	const row = store.get(record.uid, { archived: true, reach: true });
	if (row ? !matches(row, record) : store.tombs().has(record.uid)) throw new Error(`#${id}: backlog conflict at ${record.uid} (another owner, changed, resumed or archived); inspect the local board before retrying`);
	return row;
}
export function saveBacklog(store: Store, project: string, rows: Destination[]) {
	if (!store.info()) store.init({ root: project });
	if (store.info()?.root !== project) throw new Error("Local backlog project changed");
	try {
		for (const row of rows) if (!existing(store, row)) store.create("pool", row.record);
	} catch (error) {
		const saved = rows.flatMap(row => {
			try { return existing(store, row) ? [`#${row.id}`] : []; } catch { return []; }
		});
		throw new Error(`${(error as Error).message}. Verified in local backlog: ${saved.join(", ") || "none"}. No source move requested; retry save after resolving the problem.`);
	}
}
/** Read every live row again, not the create replies. Call before the source move and again before closing. */
export function verified(store: Store, rows: Destination[]) {
	return rows.map(row => {
		const got = store.get(row.record.uid, { reach: true });
		if (!got || !matches(got, row.record)) throw new Error(`#${row.id}: local backlog ${row.record.uid} missing or changed; inspect it and retry`);
		return `#${row.id} → ${got.alias} (${got.uid})`;
	});
}

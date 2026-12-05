import type { PoolTask } from "./rule.ts";

// A pool task checked as it is posted (docs/specs/2026-12-02-todo-pool.md §3), here (and pure) so the link's push (link/pool.ts) checks a task from a teammate as a post checks one from a session.

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
export const SUBJECT_MAX = 200;
/** The pool writes proof on its item, never on the task or in caller-owned metadata. */
export function withoutProof({ priorityProof: _proof, ...task }: PoolTask): PoolTask {
	if (!task.metadata || !("priorityProof" in task.metadata)) return task;
	const { priorityProof: _nested, ...metadata } = task.metadata;
	return { ...task, metadata };
}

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

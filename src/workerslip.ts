// Checked fields for the worker door and pool push.
export interface WorkerSpec { label: string; branch: string; base?: string; model?: string; points: number }
/** A pi session id as the receipts print it: the full uuid, never a prefix and never a path. */
export const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const WORKER_DEFAULT_POINTS = 1, WORKER_MIN_POINTS = 0.25, WORKER_MAX_POINTS = 10;
const BRANCH = /^[A-Za-z0-9._/-]{1,100}$/, MODEL = /^[A-Za-z0-9._:/@-]{1,120}$/, BASE = /^(?:[0-9a-f]{40}|[A-Za-z0-9._/-]{1,100})$/;
/** Branches a worker never takes: the integration lines and the trains' (apps.json `integration` adds its own on the box). */
const RESERVED = [/^(?:main|master|develop|HEAD)$/i, /^release\//, /^pre-dev\//, /^train-/, /^agent-train\//, /^train\//];

/** Why a branch name is refused, or nothing: the pattern, no `..`, `//`, `@{`, a leading `-` or `/`, a trailing `/`, `.` or `.lock`, no component that starts with `.`, and no reserved name. */
export function branchProblem(b: string, reserved: readonly string[] = []): string | undefined {
	if (!BRANCH.test(b)) return "must be 1 to 100 of A-Z a-z 0-9 . _ / -";
	if (b.startsWith("-") || b.startsWith("/") || b.endsWith("/") || b.endsWith(".") || b.endsWith(".lock") || b.includes("..") || b.includes("//") || b.split("/").some((c) => c.startsWith("."))) return "is not a branch name git takes";
	if (RESERVED.some((r) => r.test(b)) || reserved.includes(b)) return "is an integration or train branch, which a worker never takes";
	return undefined;
}
/** Points as the box keeps them: 0.25 to 10 in quarter steps; none given is 1. */
export const clampPoints = (n: number | undefined) => (n === undefined || !Number.isFinite(n) ? WORKER_DEFAULT_POINTS : Math.min(WORKER_MAX_POINTS, Math.max(WORKER_MIN_POINTS, Math.round(n * 4) / 4)));
const cleanLabel = (s: string) => s.replace(/[\u0000-\u001f\u007f|]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);

/** The problems of a spec as given (by the controller main, or read back from a slip). */
type Given = { label?: unknown; branch?: unknown; base?: unknown; model?: unknown; points?: unknown };
export function specProblems(s: Given): string[] {
	const out: string[] = [];
	if (s.label !== undefined && (typeof s.label !== "string" || !cleanLabel(s.label))) out.push("label must be a non-empty string");
	if (typeof s.branch === "string") { const p = branchProblem(s.branch); if (p) out.push(`branch ${p}`); }
	else out.push("branch is required");
	if (s.base !== undefined && (typeof s.base !== "string" || !BASE.test(s.base) || s.base.includes("..") || s.base.startsWith("-"))) out.push("base must be a branch name of origin or a 40-hex commit");
	if (s.model !== undefined && (typeof s.model !== "string" || !MODEL.test(s.model))) out.push("model must be a model id (A-Z a-z 0-9 . _ : / @ -, at most 120)");
	if (s.points !== undefined && (typeof s.points !== "number" || !Number.isFinite(s.points) || s.points <= 0)) out.push("points must be a number over 0");
	return out;
}
/** The spec, checked; throws with every problem. The label defaults to the branch. */
export function workerSpec(s: Given): WorkerSpec {
	const p = specProblems(s);
	if (p.length) throw new Error(`sb: worker ${p.join("; ")}`);
	const branch = s.branch as string;
	return { label: typeof s.label === "string" ? cleanLabel(s.label) : branch, branch, ...(typeof s.base === "string" ? { base: s.base } : {}), ...(typeof s.model === "string" ? { model: s.model } : {}), points: clampPoints(s.points as number | undefined) };
}

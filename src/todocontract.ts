// pi-todo-ledger CONTRACT.md v1: ask on `pi.events`, never import the ledger. An empty `out` means no ledger answered.

export const CHECK_EVENT = "todo:check", PHASE_EVENT = "todo:phase", BRANCHES_EVENT = "todo:branches";
export type Phase = "none" | "draft" | "locked" | "armed" | "shown";
const PHASES: readonly string[] = ["none", "draft", "locked", "armed", "shown"];

/** The ledger's verdict on the check of a todo a launch binds. */
export type CheckReply =
	| { ok: true; phase: Exclude<Phase, "none">; rendered: string }
	| { ok: true; phase: "none" }
	| { ok: false; refusals: string[]; closest?: Record<string, string> };

interface Events { emit(event: string, data: unknown): void }
type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.every((s) => typeof s === "string");

/** A reply as the contract shapes it, else undefined (a ledger of another shape counts as none). */
function checkReplyOf(out: unknown): CheckReply | undefined {
	if (!isObject(out)) return undefined;
	if (out.ok === false) return strings(out.refusals) && out.refusals.length ? { ok: false, refusals: out.refusals, ...(isObject(out.closest) ? { closest: Object.fromEntries(Object.entries(out.closest).filter(([, v]) => typeof v === "string")) as Record<string, string> } : {}) } : undefined;
	if (out.ok !== true || !PHASES.includes(out.phase as string)) return undefined;
	if (out.phase === "none") return { ok: true, phase: "none" };
	return typeof out.rendered === "string" ? { ok: true, phase: out.phase as Exclude<Phase, "none">, rendered: out.rendered } : undefined;
}

/** Asks the ledger, synchronously, about the check of the todo `item` a launch (or, with `resume`, a resume) binds in the child's checkout `cwd`. Undefined: no ledger answered. */
export function askCheck(events: Events | undefined, item: string, cwd: string, resume = false): CheckReply | undefined {
	if (!events) return undefined;
	const req: { v: 1; item: string; cwd: string; resume?: true; out?: unknown } = { v: 1, item, cwd, ...(resume ? { resume: true as const } : {}) };
	try { events.emit(CHECK_EVENT, req); } catch { return undefined; }
	return checkReplyOf(req.out);
}

/** What the ledger says of one todo's completion (`todo:phase`). */
export interface PhaseReport {
	phase: Phase; bound: boolean; head?: string; completable: boolean; reason?: string; rendered?: string;
	missing: { commands: string[]; red: string[]; verdicts: { index: number; kind: string; text: string }[]; runner?: string };
}
/** One bound todo's branch as `todo:branches` reports it: `cleanup` holds the exact lines the main may run, empty unless its branch may go. */
export interface BranchEntry { session: string; id: number; uid?: string; subject: string; status: string; repo: string; ref: string; worktree?: string; state?: string; head: string | null; error?: string; cleanup: string[] }

/** A promise reply slot, bounded by `ms`. A missing, malformed, rejected or late reply counts as no answer. */
async function settle(events: Events | undefined, event: string, session: string, fresh: boolean, ms: number, fields?: Json): Promise<unknown> {
	const req: Json = { v: 1, session, ...(fresh && { fresh }), ...fields };
	let timer: NodeJS.Timeout | undefined;
	try {
		events?.emit(event, req);
		const out = req.out;
		if (!isObject(out) || typeof out.then !== "function" || typeof out.catch !== "function") return;
		return await Promise.race([out, new Promise<undefined>((done) => { timer = setTimeout(() => done(undefined), ms).unref(); })]);
	} catch { return undefined; } finally { if (timer) clearTimeout(timer); }
}
const matches = (r: Json, session: string) => r.error === undefined && r.ok !== false && (r.v === undefined || r.v === 1) && (r.session === undefined || r.session === session);
function validPhase(r: unknown, session: string, uid: string): r is PhaseReport {
	if (!isObject(r) || !matches(r, session) || (r.uid !== undefined && r.uid !== uid) || (r.reason !== undefined && typeof r.reason !== "string")) return false;
	if (!PHASES.includes(r.phase as string) || typeof r.bound !== "boolean" || typeof r.completable !== "boolean") return false;
	const m = r.missing;
	return isObject(m) && strings(m.commands) && strings(m.red) && Array.isArray(m.verdicts) && m.verdicts.every(v => isObject(v) && Number.isSafeInteger(v.index) && typeof v.kind === "string" && typeof v.text === "string");
}
/** `renderCwd` asks for the child's brief as well as the ordinary completion report. */
export async function askPhases(events: Events | undefined, session: string, items: string[], fresh = false, ms = 20_000, renderCwd?: string): Promise<Record<string, PhaseReport> | undefined> {
	if (!items.length) return undefined;
	const got = await settle(events, PHASE_EVENT, session, fresh, ms, { items, ...(renderCwd && { renderCwd }) });
	if (!isObject(got) || !matches(got, session) || !isObject(got.items)) return undefined;
	return Object.fromEntries(Object.entries(got.items).filter(([uid, r]) => validPhase(r, session, uid))) as Record<string, PhaseReport>;
}
export async function askBranches(events: Events | undefined, session: string, fresh = false, ms = 20_000, strict = false): Promise<BranchEntry[] | undefined> {
	const got = await settle(events, BRANCHES_EVENT, session, fresh, ms);
	if (!isObject(got) || !Array.isArray(got.branches)) return undefined;
	const rows = got.branches.filter((b): b is BranchEntry => isObject(b) && typeof b.ref === "string" && Number.isSafeInteger(b.id) && strings(b.cleanup));
	// A partial answer can supply cleanup hints, never permission to skip the boss's confirm.
	if (strict && (!matches(got, session) || rows.length !== got.branches.length || rows.some(b => b.session !== session || !b.ref))) return;
	return rows;
}

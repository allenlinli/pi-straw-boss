import { randomBytes } from "node:crypto";
import { ADJUST_STEP, applyAdjust } from "../capadjust.ts";
import { ADJUST_CAP, type AdjustSink, type AdjustWire } from "../link/capwire.ts";
import type { LinkHolder } from "../link/holder.ts";
import { restrictLabel } from "../link/text.ts";

// The sb server's side of a box's worker cap moved by a standing main (the boss's decision A2, 2026-12-06): on the attended controller, `request` checks the call, sends `set` to the box through the
// link holder and waits a while for its answer (a later one is told to the main when it comes); on the box, the holder's sink applies a `set` that passed the holder's checks (capadjust.ts) and answers.
// Who may call is decided where the call comes in (linkwaitsops.ts `cap-adjust`: a main of this computer whose pane says it is standing); what the box takes is the box's own policy (holdadjust.ts).

/** How long the call waits for the box's answer before it says it was sent. */
export const ADJUST_WAIT_MS = 30_000;
const KEEP_MS = 3_600_000;
type Answer = { ok: boolean; error?: string; [key: string]: unknown };
export interface CapAdjustDeps {
	stateDir: string; now(): number; log(event: string, facts: Record<string, string | number | boolean>): void;
	holder(): Pick<LinkHolder, "resolveTeammate" | "attendedOf" | "capsFor" | "sendAdjust"> | undefined;
	/** Whether this computer is attended: only an attended device asks a box to move its cap. */ attended(): boolean;
	/** The box: a quiet note for its towers of an adjustment it applied (review R-F008), read at their next run; it wakes nothing. */ note?(text: string): void;
	waitMs?: number;
}
/** A call: the main that makes it (session id and name), the box by label, short id or id, the change from the box's base, the reason, and how a late answer reaches the main. */
export interface CapAdjustRequest { session: string; main: string; device: string; delta: unknown; why: unknown; tell?(text: string): void }

const pts = (n: number) => `${Math.round(n * 100) / 100}`;
/** What the main is told of a box's answer. */
export function answerText(box: string, m: AdjustWire): string {
	if (m.op === "applied") return m.delta === 0 ? `${box} is back at its boss's ${pts(m.base)} points.` : `${box} now caps its workers at ${pts(m.value)} points (its boss's ${pts(m.base)}, ${m.delta > 0 ? "+" : ""}${pts(m.delta)}).`;
	return `${box} refused: ${m.op === "refused" ? m.why : "no answer it knows"}.`;
}

export function createCapAdjust(d: CapAdjustDeps) {
	const pending = new Map<string, { device: string; box: string; at: number; done(text: string): void }>();
	const sink: AdjustSink = {
		// The box: a `set` that passed the holder's checks.
		take(m) {
			const id = m.message.id;
			if (m.message.op !== "set") return { op: "refused", id, why: "that is no request" };
			const r = applyAdjust(d.stateDir, { delta: m.message.delta, by: { device: m.from, label: m.fromLabel, main: m.message.main }, why: m.message.why }, d.now());
			d.log("cap-adjust", { from: m.from.slice(0, 6), label: restrictLabel(m.fromLabel), main: restrictLabel(m.message.main), delta: m.message.delta, verdict: r.ok ? "applied" : "refused", ...(r.ok ? { value: r.value, base: r.base } : {}) });
			if (r.ok) d.note?.(`cap ${pts(r.value)} (boss ${pts(r.base)}, ${r.delta === 0 ? "back" : `${r.delta > 0 ? "+" : ""}${pts(r.delta)}`}) by ${restrictLabel(m.fromLabel)} · ${restrictLabel(m.message.main)}: ${m.message.why}`);
			return r.ok ? { op: "applied", id, value: r.value, base: r.base, delta: r.delta } : { op: "refused", id, why: r.error };
		},
		// The controller: a box's answer to a request of this device, from the device it went to, taken once.
		answered(m) {
			const p = pending.get(m.message.id);
			if (!p || p.device !== m.from) return void d.log("cap-adjust-answer-dropped", { from: m.from.slice(0, 6), id: m.message.id.slice(0, 8) });
			pending.delete(m.message.id);
			p.done(answerText(p.box, m.message));
		},
	};
	async function request(r: CapAdjustRequest): Promise<Answer> {
		const now = d.now();
		for (const [id, p] of pending) if (now - p.at > KEEP_MS) pending.delete(id);
		if (!d.attended()) return { ok: false, error: "An unattended device does not adjust another device's capacity" };
		const holder = d.holder();
		if (!holder) return { ok: false, error: "No link holder is running on this computer" };
		const delta = typeof r.delta === "number" && Number.isFinite(r.delta) ? Math.round(r.delta * 100) / 100 : NaN, why = typeof r.why === "string" ? r.why.trim() : "";
		if (Number.isNaN(delta)) return { ok: false, error: "delta is the change from the box's capacity.budget in points, -2 to 2 (0 puts it back)" };
		if (Math.abs(delta) > ADJUST_STEP) return { ok: false, error: `A standing main moves a box's cap at most ${ADJUST_STEP} either way of its boss's capacity.budget; more than that is the boss's: ask the boss` };
		if (!why) return { ok: false, error: "say why the cap moves (why)" };
		const target = holder.resolveTeammate(r.device);
		if (!target.ok) return target;
		const box = `${restrictLabel(target.label)} (${target.short})`;
		if (holder.attendedOf(target.team, target.id) !== false) return { ok: false, error: `${box} is no unattended box: its own boss sets its capacity` };
		if (!holder.capsFor(target.team, target.id).includes(ADJUST_CAP)) return { ok: false, error: `${box} takes no capacity adjustments: its fresh caps list no ${ADJUST_CAP} (an older pi-straw-boss, or not heard from for 2 hours)` };
		const id = randomBytes(16).toString("hex");
		let late = false, settle!: (text: string) => void;
		const answer = new Promise<string>((resolve) => (settle = resolve));
		pending.set(id, { device: target.id, box, at: now, done: (text) => (late ? r.tell?.(text) : settle(text)) });
		try {
			await holder.sendAdjust(target.team, target.id, { op: "set", id, delta, why, main: r.main });
		} catch (error) {
			pending.delete(id);
			return { ok: false, error: `Nothing was sent to ${box}: ${(error as Error).message}` };
		}
		d.log("cap-adjust-sent", { to: target.short, delta, main: restrictLabel(r.main) });
		const text = await Promise.race([answer, new Promise<undefined>((resolve) => {
			const timer = setTimeout(resolve, d.waitMs ?? ADJUST_WAIT_MS);
			void answer.then(() => clearTimeout(timer));
		})]);
		if (text !== undefined) return { ok: true, text };
		late = true;
		return { ok: true, text: `Sent to ${box}; it has not answered yet. It applies the change when it takes the message, and sb tells you its answer.` };
	}
	return { sink, request };
}

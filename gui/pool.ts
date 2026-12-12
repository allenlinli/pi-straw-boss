import { timeBlocked } from "../src/pool/timeblock.ts";
import type { PoolRow } from "../src/pool/view.ts";
import { h } from "./dom.ts";
import { m } from "./sentences.ts";
import type { Answer } from "./post.ts";

// The Pool fold of the head page's work board (docs/specs/2026-12-02-todo-pool.md, A9): this computer's open and claimed pool items, each with its state, holder, due and points, and Drop, which asks first in the
// page's sheet and posts `pool/drop {item}`. Every field is model- or script-written text, drawn as text only.

interface Io {
	choose(question: string, options: { label: string; value: string; tone?: "danger" }[]): Promise<string | undefined>;
	post(path: string, body: Record<string, unknown>): Promise<Answer>;
	now(): number;
	later(fn: () => void, ms: number): void;
}
const dropping = new Set<string>();

// Show the local date even today, so a standing due time stays unambiguous across midnight.
function stamp(at: number, label: (input: { time: string }) => string) {
	const date = new Date(at);
	const time = date.toLocaleString(undefined, { year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "shortOffset",
		...(at % 60_000 && { second: "2-digit" }), ...(at % 1000 && { fractionalSecondDigits: 3 }) });
	return h("time", { datetime: date.toISOString() }, label({ time }));
}

// The board can keep the same snapshot past a deadline. Update the open fold without replacing a focused button.
function watchClock(fold: HTMLElement, clock: HTMLElement, limits: Map<HTMLElement, number>, io: Io) {
	let scheduled = false;
	const tick = () => {
		if (!fold.isConnected || !fold.hasAttribute("open")) return;
		const now = io.now();
		clock.textContent = new Date(now).toLocaleString(undefined, { month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit" });
		let delay = 60_000 - now % 60_000;
		for (const [limit, until] of limits) {
			if (timeBlocked(until, now)) delay = Math.min(delay, until - now);
			else { limit.remove(); limits.delete(limit); }
		}
		if (!scheduled) {
			scheduled = true;
			io.later(() => { scheduled = false; tick(); }, delay);
		}
	};
	fold.addEventListener("toggle", tick);
}

/** The fold, or none without items. `done(text)` writes the board's note and redraws. */
export function poolFold(rows: PoolRow[] | undefined, io: Io, done: (text: string) => void): HTMLElement | undefined {
	if (!rows?.length) return undefined;
	const drop = async (r: PoolRow) => {
		if (dropping.has(r.id)) return;
		dropping.add(r.id);
		try {
			if (!(await io.choose(m.board_pool_drop_ask({ id: r.id, subject: r.subject }), [{ label: m.board_pool_drop(), value: "drop", tone: "danger" }]))) return;
			const a = await io.post("pool/drop", { item: r.id }).catch((): Answer => ({ ok: false, status: 0, body: {} }));
			done(a.ok ? m.board_pool_dropped() : (a.body.reason ?? m.no_answer()));
		} finally { dropping.delete(r.id); }
	};
	const now = io.now(), limits = new Map<HTMLElement, number>(), clock = h("span", { class: "board-pool-clock" });
	const claimed = rows.filter(r => r.state === "claimed").length;
	const summary = h("summary", null, h("b", null, m.board_pool_title({ count: rows.length })),
		h("span", { class: "board-pool-counts" }, m.board_pool_counts({ open: rows.length - claimed, claimed })), clock);
	const items = rows.map(r => {
		const b = h("button", { type: "button", class: "pair-btn board-pool-drop", "aria-label": m.board_pool_drop_label({ id: r.id, subject: r.subject }), ...(dropping.has(r.id) ? { disabled: "" } : {}) }, m.board_pool_drop());
		b.onclick = () => void drop(r);
		const facts = h("div", { class: "board-pool-facts" });
		if (r.state === "claimed" && r.holder) facts.append(h("span", { class: "board-pool-holder" }, m.board_pool_holder({ holder: r.holder })));
		if (r.state === "open" && r.until !== undefined && timeBlocked(r.until, now)) {
			const limit = h("span", { class: "board-pool-limit" }, stamp(r.until, m.board_pool_until));
			limits.set(limit, r.until);
			facts.append(limit);
		}
		// All prerequisites count, even finished ones. This projection says nothing about their resolution.
		if (r.after && r.after > 0) facts.append(h("span", null, m.board_pool_after({ count: r.after })));
		if (r.kind === "standing") facts.append(h("span", null, m.board_pool_standing(), r.due !== undefined && m.board_cap_sep(), r.due !== undefined && stamp(r.due, m.board_pool_due)));
		return h("li", { class: "board-pool-row", "data-state": r.state, "data-item": r.id },
			h("b", null, r.subject), h("code", null, r.id),
			h("span", { class: "board-pool-state" }, r.state === "claimed" ? m.board_pool_claimed() : m.board_pool_open()),
			h("span", { class: "board-pool-project" }, r.project, m.board_cap_sep(), m.board_cap_points({ points: String(r.points) })), facts, b);
	});
	const fold = h("details", { class: "board-pool" }, summary, h("ul", null, ...items));
	watchClock(fold, clock, limits, io);
	return fold;
}

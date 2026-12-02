import type { PoolRow } from "../src/pool/view.ts";
import { h } from "./dom.ts";
import { m } from "./sentences.ts";
import type { Answer } from "./post.ts";

// The Pool fold of the head page's work board (docs/specs/2026-12-02-todo-pool.md, A9): this computer's open and claimed pool items, each with its state, holder, due and points, and Drop, which asks first in the
// page's sheet and posts `pool/drop {item}`. Every field is model- or script-written text, drawn as text only.

type Io = { choose(question: string, options: { label: string; value: string; tone?: string }[]): Promise<string | undefined>; post(path: string, body: Record<string, unknown>): Promise<Answer> };
const dropping = new Set<string>();
const hm = (at: number) => new Date(at).toTimeString().slice(0, 5);
/** One row's words: `claimed by 01c9a2b3 · app · 2 pts · due 14:30`. */
export const poolRowText = (r: PoolRow) => [r.state === "claimed" ? m.board_pool_claimed({ holder: r.holder ?? "" }) : m.board_pool_open(), r.project, m.board_cap_points({ points: String(r.points) }), ...(r.kind === "standing" ? [r.due !== undefined ? m.board_pool_due({ time: hm(r.due) }) : m.board_pool_standing()] : [])].join(m.board_cap_sep());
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
	return h("details", { class: "board-pool" }, h("summary", null, m.board_pool_title({ count: rows.length })),
		h("ul", null, ...rows.map((r) => {
			const b = h("button", { type: "button", class: "pair-btn board-pool-drop", ...(dropping.has(r.id) ? { disabled: "" } : {}) }, m.board_pool_drop());
			b.onclick = () => void drop(r);
			return h("li", { class: "board-pool-row", "data-state": r.state }, h("b", null, r.subject), h("span", { class: "board-cap" }, poolRowText(r)), h("code", null, r.id), b);
		})));
}

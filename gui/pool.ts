import { timeBlocked } from "../src/pool/timeblock.ts";
import type { PoolRow } from "../src/pool/view.ts";
import { h } from "./dom.ts";
import { poolClock, poolStamp } from "./pooltime.ts";
import { m } from "./sentences.ts";
import type { Answer } from "./post.ts";

// The Pool fold of the head page's work board. All row fields are drawn as text, and only the item's id names a Drop.
interface Io {
	choose(question: string, options: { label: string; value: string; tone?: "danger" }[]): Promise<string | undefined>;
	post(path: string, body: Record<string, unknown>): Promise<Answer>;
	now(): number;
	later(fn: () => void, ms: number): void | (() => void);
}
const dropping = new Set<string>();
const pools = new WeakMap<HTMLElement, ReturnType<typeof mountPool>>();

async function drop(r: PoolRow, button: HTMLButtonElement, io: Io, done: (text: string) => void) {
	if (dropping.has(r.id)) return;
	dropping.add(r.id);
	try {
		if (!(await io.choose(m.board_pool_drop_ask({ id: r.id, subject: r.subject }), [{ label: m.board_pool_drop(), value: "drop", tone: "danger" }]))) return;
		button.disabled = true;
		const a = await io.post("pool/drop", { item: r.id }).catch((): Answer => ({ ok: false, status: 0, body: {} }));
		done(a.ok ? m.board_pool_dropped() : (a.body.reason ?? m.no_answer()));
	} finally { dropping.delete(r.id); button.disabled = false; }
}

// Older snapshots have only the prerequisite count. The server resolves each link and its effect separately.
interface DisplayRow extends PoolRow {
	ticket?: string;
	waitsOn?: Array<{ link: string; state: string; blocking: boolean }>;
}

function waitState(state: string) {
	switch (state) {
		case "landed": return m.board_pool_landed();
		case "open": return m.stat_waiting();
		case "returned": return m.board_pool_returned();
		case "dropped": return m.board_pool_wait_dropped();
		default: return m.board_pool_unknown();
	}
}

function waitList(waits: NonNullable<DisplayRow["waitsOn"]>) {
	const label = m.board_pool_waits();
	return h("div", { class: "board-pool-waits" }, h("b", { "aria-hidden": "true" }, label),
		h("ul", { "aria-label": label }, ...waits.map(({ link, state, blocking }) => h("li", null,
			h("code", null, link), h("span", { "data-resolution": state }, waitState(state)),
			h("span", { "data-blocking": String(blocking) }, blocking ? m.board_pool_blocking() : m.board_pool_not_blocking())))));
}

function rowContent(r: DisplayRow, now: number) {
	const facts = h("div", { class: "board-pool-facts" }), claimed = r.state === "claimed";
	const phone = claimed && h("span", { class: "board-pool-claim-phone" }, r.holder ? m.board_pool_claim_phone({ holder: r.holder }) : m.board_pool_claimed(),
		r.kind === "standing" && m.board_cap_sep(), r.kind === "standing" && m.board_pool_standing());
	if (r.state === "claimed" && r.holder) facts.append(h("span", { class: "board-pool-holder" }, m.board_pool_holder({ holder: r.holder })));
	if (r.state === "open" && r.until !== undefined && timeBlocked(r.until, now)) {
		facts.append(h("div", { class: "board-pool-limit", "data-until": String(r.until) }, poolStamp(r.until, now, "limit")));
	}
	if (!r.waitsOn?.length && r.after && r.after > 0) facts.append(h("span", null, m.board_pool_after({ count: r.after })));
	if (r.kind === "standing") facts.append(r.due === undefined ? h("span", { class: "board-pool-standing" }, m.board_pool_standing())
		: poolStamp(r.due, now, claimed ? "claimed-due" : "due"));
	const identity = h("div", { class: "board-pool-identity" }, h("code", null, r.id), r.ticket &&
		h("span", { class: "board-pool-ticket" }, h("span", null, m.board_pool_ticket(), " "), r.ticket));
	return [h("b", null, r.subject), identity, ...(phone ? [phone] : []),
		h("span", { class: "board-pool-state" }, r.state === "claimed" ? m.board_pool_claimed() : m.board_pool_open()),
		h("span", { class: "board-pool-project" }, r.project, m.board_cap_sep(), m.board_cap_points({ points: String(r.points) })), facts,
		...(r.waitsOn?.length ? [waitList(r.waitsOn)] : [])];
}

// Reorder around the focused row. Even moving that same node with append would blur its button.
function order(list: HTMLElement, rows: HTMLElement[]) {
	const current = Array.from(list.children);
	if (current.length === rows.length && rows.every((row, i) => row === current[i])) return;
	const at = rows.findIndex(row => row.contains(document.activeElement));
	if (at < 0) list.replaceChildren(...rows);
	else {
		rows[at]!.before(...rows.slice(0, at));
		list.append(...rows.slice(at + 1));
	}
}

// Limit and due are separate disclosures, even when both times happen to be the same.
function refreshContent(row: HTMLElement, button: HTMLButtonElement, r: PoolRow, now: number) {
	const active = document.activeElement;
	const stamp = active && row.contains(active) ? active.closest<HTMLDetailsElement>(".board-pool-stamp") : null;
	for (const child of Array.from(row.children)) if (child !== button) child.remove();
	button.before(...rowContent(r, now));
	if (stamp && document.activeElement === document.body) {
		const next = row.querySelector<HTMLDetailsElement>(`[data-stamp="${stamp.dataset.stamp}"]`);
		if (stamp.hasAttribute("open")) next?.setAttribute("open", "");
		(next?.querySelector("summary") ?? row).focus();
	}
}

function mountPool(body: HTMLElement, io: Io, done: (text: string) => void) {
	const title = h("b", null), counts = h("span", { class: "board-pool-counts" });
	const list = h("ul", null), clock = poolClock(list);
	const header = body.closest(".head-board")?.querySelector("summary");
	header?.append(clock.desktop);
	const summary = h("summary", null, title, counts, clock.phone);
	const fold = h("details", { class: "board-pool" }, summary, list);
	const keyed = new Map<string, { row: HTMLElement; button: HTMLButtonElement; signature: string }>();
	let cancel: void | (() => void);
	const tick = (now = io.now()) => {
		cancel?.();
		cancel = undefined;
		if (!fold.isConnected || !fold.hasAttribute("open")) return;
		clock.update(now);
		let delay = 60_000 - now % 60_000;
		for (const limit of list.querySelectorAll<HTMLElement>(".board-pool-limit")) {
			const until = Number(limit.dataset.until);
			if (timeBlocked(until, now)) delay = Math.min(delay, until - now);
			else {
				if (limit.contains(document.activeElement)) limit.closest<HTMLElement>(".board-pool-row")?.focus();
				limit.remove();
			}
		}
		cancel = io.later(() => tick(), delay);
	};
	fold.addEventListener("toggle", () => tick());
	body.append(fold);
	return {
		remove() {
			cancel?.();
			for (const cell of keyed.values()) cell.button.onclick = null;
			keyed.clear();
			if (fold.contains(document.activeElement)) header?.focus();
			clock.desktop.remove();
			fold.remove();
		},
		update(rows: PoolRow[], now: number) {
			const claimed = rows.filter(r => r.state === "claimed").length;
			title.textContent = m.board_pool_title({ count: rows.length });
			counts.textContent = m.board_pool_counts({ open: rows.length - claimed, claimed });
			const ids = new Set(rows.map(r => r.id));
			for (const [id, cell] of keyed) if (!ids.has(id)) {
				cell.button.onclick = null;
				if (cell.row.contains(document.activeElement)) summary.focus();
				cell.row.remove();
				keyed.delete(id);
			}
			order(list, rows.map(r => {
				let cell = keyed.get(r.id);
				if (!cell) {
					const button = h("button", { type: "button", class: "pair-btn board-pool-drop" });
					cell = { button, row: h("li", { class: "board-pool-row", "data-item": r.id, tabindex: "-1" }, button), signature: "" };
					keyed.set(r.id, cell);
				}
				const signature = JSON.stringify([r, m.board_pool_open()]);
				if (cell.signature !== signature) {
					const { row, button } = cell;
					cell.signature = signature;
					row.dataset.state = r.state;
					refreshContent(row, button, r, now);
					button.textContent = m.board_pool_drop();
					button.setAttribute("aria-label", m.board_pool_drop_label({ id: r.id, subject: r.subject }));
					button.onclick = () => void drop(r, button, io, done);
				}
				return cell.row;
			}));
			tick(now);
		},
	};
}

export function clearPool(body: HTMLElement) {
	pools.get(body)?.remove();
	pools.delete(body);
}

export function fillPool(body: HTMLElement, rows: PoolRow[] | undefined, io: Io, done: (text: string) => void, now: number) {
	if (!rows?.length) return clearPool(body);
	const pool = pools.get(body) ?? mountPool(body, io, done);
	pools.set(body, pool);
	pool.update(rows, now);
}

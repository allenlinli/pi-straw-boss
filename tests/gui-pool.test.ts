import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { openStore, storeDirFor, type WorkRecord } from "@weihung1017/work-store";
import { bindOp } from "@weihung1017/work-store/rules";
import { claimItem, finishItem, poolKey, postItem } from "../src/pool/store.ts";
import { poolRows, type PoolRow } from "../src/pool/view.ts";
import { fakeClock } from "./fake-clock.ts";
import { El, page, sessionGlobals } from "./fake-dom.ts";

sessionGlobals();
const { fillBoard, io } = await import("../gui/board.ts");
const { overwriteGetLocale } = await import("../gui/paraglide/runtime.js");
const NOW = Date.parse("2026-12-13T15:59:59.000Z"), END = NOW + 1000;
const open: PoolRow = { id: "p_k3f7qa2bcd", subject: "Check <img> totals", project: "Harbor API", points: 3, state: "open", kind: "once" };
const saved = { ...io }, zone = process.env.TZ;
afterEach(() => {
	page.body.replaceChildren();
	Object.assign(io, saved);
	overwriteGetLocale(() => "en");
	if (zone === undefined) delete process.env.TZ;
	else process.env.TZ = zone;
});

function board(pool: PoolRow[], start = NOW) {
	const clock = fakeClock(start), box = new El("details"), body = new El("div");
	io.now = clock.now;
	const alarms = new Set<() => void>();
	io.later = (fn, ms) => {
		alarms.add(fn);
		clock.at(clock.elapsed() + ms, () => { if (alarms.delete(fn)) fn(); });
		return () => { alarms.delete(fn); };
	};
	body.className = "board-rows";
	box.className = "head-board";
	box.setAttribute("open", "");
	const header = new El("summary");
	header.append(new El("b"), new El("span"));
	box.append(header, body);
	page.body.append(box);
	const draw = (rows: PoolRow[], main = "c") => fillBoard(box as never, { bases: [], board: [{ session: "s", workspace: "a", tab: "b", main, state: "idle", items: [] }], pool: rows });
	draw(pool);
	const fold = box.querySelector(".board-pool")!;
	const toggle = (on: boolean) => { fold.toggleAttribute("open", on); fold.dispatchEvent({ type: "toggle" }); };
	if (fold) toggle(true);
	return { box, clock, alarms, toggle, draw, rows: () => box.querySelectorAll(".board-pool-row") };
}

test("unrelated board changes keep the open fold, keyed rows, focus and live clock; updates use current data, in current order", async () => {
	const next = { ...open, id: "p_yeabcd3z4x", subject: "Second" };
	const { draw, box, rows, clock, alarms } = board([open, next]);
	const fold = box.querySelector(".board-pool")!, [first, second] = rows(), drop = first!.querySelector("button")!;
	drop.focus();
	draw([open, next], "changed");
	assert.ok(box.querySelector(".board-pool[open]") === fold, "a different main changed");
	assert.ok(page.activeElement === drop);
	const changed = { ...open, subject: "Revised", points: 5, after: 2, until: NOW + 50 };
	draw([next, changed]);
	assert.ok(rows()[0] === second && rows()[1] === first);
	assert.ok(page.activeElement === drop && first!.querySelector("button") === drop);
	assert.match(first!.textContent, /Revised/);
	assert.match(first!.textContent, /5 pts/);
	assert.match(first!.textContent, /Blocked until/);
	assert.equal(alarms.size, 1);
	clock.advance(50);
	assert.doesNotMatch(first!.textContent, /Blocked until/);
	assert.match(first!.textContent, /2 prerequisites/);
	let question = "";
	io.choose = async q => { question = q; return undefined; };
	drop.click();
	await Promise.resolve();
	assert.ok(question.includes(changed.subject) && question.includes(open.id));
	assert.ok(drop.getAttribute("aria-label")?.includes(changed.subject));
	draw([{ ...changed, state: "claimed", holder: "new-main" }]);
	assert.equal(rows().length, 1);
	assert.ok(rows()[0] === first && !second!.isConnected && page.activeElement === drop);
	assert.match(first!.textContent, /new-main/);
	assert.match(fold.querySelector("summary")!.textContent, /0 open \/ 1 claimed/);
	draw([]);
	assert.equal(box.querySelector(".board-pool"), null);
	assert.equal(alarms.size, 0);
});

test("closing, hiding and reopening the board never leave duplicate or stale work pool timers", () => {
	const { box, alarms, toggle, draw, clock } = board([{ ...open, until: END }]);
	assert.equal(alarms.size, 1);
	toggle(false);
	assert.equal(alarms.size, 0);
	toggle(true);
	draw([{ ...open, until: END + 2000 }]);
	clock.advance(1000);
	assert.match(box.textContent, /Blocked until/);
	assert.equal(alarms.size, 1);
	fillBoard(box as never, undefined);
	assert.equal(alarms.size, 0);
	assert.equal(box.querySelector(".board-pool"), null);
});

test("only future open rows say Blocked until; every positive count is neutral, including at equality and on claimed rows", () => {
	for (const state of ["open", "claimed"] as const) for (const until of [END + 1, END, END - 1, undefined]) for (const after of [2, 1, 0, undefined]) {
		const [row] = board([{ ...open, state, until, after, ...(state === "claimed" && { holder: "01c9a2b3" }) }], END).rows();
		const text = row!.textContent, why = JSON.stringify({ state, until, after });
		assert.equal(text.includes("Blocked until"), state === "open" && Boolean(until && until > END), why);
		const counts = row!.querySelectorAll("span").map(s => s.textContent).filter(s => /^\d+ prerequisites?$/.test(s));
		assert.deepEqual(counts, after ? [after === 1 ? "1 prerequisite" : "2 prerequisites"] : [], why);
		assert.ok(text.includes(state === "claimed" ? "01c9a2b3" : "Open"), why);
		assert.doesNotMatch(text, /ready|claimable|landed|cleared/i);
	}
});

test("with no new snapshot, remove each time block in place at its own deadline; keep the fold, focus and prerequisites", () => {
	const { clock, rows, box, toggle } = board([{ ...open, until: END - 500, after: 3 }, { ...open, id: "p_yeabcd3z4x", until: END + 42 }]);
	const [first, second] = rows(), button = first!.querySelector("button")!;
	button.focus();
	clock.advance(499); // The first deadline is between minute ticks.
	assert.match(first!.textContent, /Blocked until/);
	clock.advance(1);
	assert.doesNotMatch(first!.textContent, /Blocked until|ready|claimable/i);
	assert.equal(first!.querySelector("time"), null);
	assert.match(first!.textContent, /3 prerequisites/);
	assert.match(second!.textContent, /Blocked until/);
	assert.equal(rows()[0], first);
	assert.equal(page.activeElement, button);
	assert.ok(box.querySelector(".board-pool[open]"));
	toggle(false);
	clock.advance(542);
	toggle(true);
	assert.doesNotMatch(second!.textContent, /Blocked until/);
});

test("timestamp focus follows the same kind across updates and goes to a safe target on expiry or removal", () => {
	const timed: PoolRow = { ...open, kind: "standing", until: END, due: END + 1000 };
	const other = { ...open, id: "p_yeabcd3z4x" };
	const { box, rows, draw, clock } = board([timed, other]);
	const row = rows()[0]!, fold = box.querySelector(".board-pool")!;
	const times = () => row.querySelectorAll(".board-pool-stamp summary");
	let drops = 0;
	io.choose = async () => { drops++; return undefined; };
	times()[1]!.focus();
	times()[1]!.closest("details")!.setAttribute("open", "");
	draw([other, { ...timed, after: 1 }]);
	assert.ok(page.activeElement === times()[1], "due keeps focus even with a time block before it");
	assert.ok(times()[1]!.closest("details")!.hasAttribute("open"));
	times()[0]!.focus();
	draw([{ ...timed, subject: "Updated" }, other]);
	assert.ok(page.activeElement === times()[0], "the time limit stays focused");
	clock.advance(1000);
	assert.ok(page.activeElement === row && row.getAttribute("tabindex") === "-1", "expiry focuses the row, not Drop or a different timestamp");
	times()[0]!.focus();
	draw([{ ...timed, state: "claimed", holder: "owner" }, other]);
	assert.ok(page.activeElement === times()[0], "a newly claimed standing row keeps due focus");
	draw([other]);
	assert.ok(page.activeElement === fold.querySelector("summary"), "the focused row left the list");
	assert.equal(drops, 0);
});

test("removing a timestamp on refresh keeps focus in its row, without taking unrelated focus on expiry or update", () => {
	const timed = { ...open, until: END };
	const { clock, draw, rows } = board([timed]);
	const row = rows()[0]!;
	row.querySelector(".board-pool-stamp summary")!.focus();
	draw([open]);
	assert.ok(page.activeElement === row);
	const outside = page.body.appendChild(new El("button"));
	outside.focus();
	draw([timed]);
	clock.advance(1000);
	draw([]);
	assert.ok(page.activeElement === outside);
});

test("the desktop clock and phone layout distinguish the holder and due time; a short local time expands to its full timestamp", () => {
	process.env.TZ = "Asia/Taipei";
	overwriteGetLocale(() => "zh-TW");
	const { box, rows, clock } = board([{ ...open, kind: "standing", state: "claimed", holder: "01c9a2b3", due: END + 321 }]);
	const [row] = rows();
	const header = box.firstElementChild!;
	assert.match(header.querySelector(".board-pool-clock")?.textContent ?? "", /這台電腦/);
	assert.equal(box.querySelector(".board-pool .board-pool-clock"), null);
	assert.ok(box.querySelector(".board-pool summary .board-pool-clock-phone"));
	assert.match(row!.querySelector(".board-pool-claim-phone")?.textContent ?? "", /01c9a2b3 已認領 · 常駐/);
	const due = row!.querySelector(".board-pool-stamp")!;
	assert.match(due.querySelector("summary")!.textContent, /2026/);
	assert.doesNotMatch(due.querySelector("summary")!.textContent, /GMT|321/);
	assert.match(due.querySelector(".board-pool-due-phone")!.textContent, /到期：/);
	clock.advance(1000); // local midnight: today no longer needs the date on the summary
	assert.doesNotMatch(row!.querySelector(".board-pool-stamp summary")!.textContent, /2026/);
	assert.match(row!.querySelector(".board-pool-full")!.textContent, /2026.*321/);
});

for (const tz of ["Asia/Taipei", "America/Los_Angeles"]) test(`local date and time for until and standing due in ${tz}, without hover`, () => {
	process.env.TZ = tz;
	overwriteGetLocale(() => "zh-TW");
	const due = END + 86_400_000, { rows } = board([{ ...open, until: END, after: 3 }, { ...open, id: "p_nwy4r56zuq", state: "claimed", holder: "01c9a2b3", kind: "standing", due }]);
	const [first, second] = rows();
	assert.match(first!.textContent, /開放/);
	assert.doesNotMatch(first!.textContent, /待認領/);
	assert.match(first!.textContent, /時間限制至/);
	assert.match(first!.textContent, /3 個前置項目/);
	assert.match(second!.textContent, /已認領/);
	assert.match(second!.textContent, /01c9a2b3/);
	assert.match(second!.textContent, /常駐/);
	assert.match(second!.textContent, /到期/);
	for (const [row, at] of [[first!, END], [second!, due]] as const) {
		const time = row.querySelector("time")!;
		assert.equal(time.getAttribute("datetime"), new Date(at).toISOString());
		const parts = new Intl.DateTimeFormat(undefined, { timeZone: tz, year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "2-digit" }).formatToParts(at);
		const full = row.querySelector(".board-pool-full")!.textContent;
		for (const p of parts.filter(p => p.type !== "literal")) assert.ok(full.includes(p.value), `${full} missing ${p.type} ${p.value}`);
	}
});

test("legacy rows need no new fields, standing without due stays standing; only Drop, with the original id after confirmation", async () => {
	assert.equal(board([]).box.querySelector(".board-pool"), null);
	const { rows } = board([open, { ...open, id: "p_yeabcd3z4x", kind: "standing" }]);
	assert.deepEqual(rows().map(r => r.querySelector("code")!.textContent), [open.id, "p_yeabcd3z4x"]);
	assert.match(rows()[1]!.textContent, /standing/i);
	const row = rows()[0]!;
	assert.equal(row.dataset.item, open.id);
	assert.equal(row.querySelector("img, a, time"), null);
	assert.match(row.textContent, /Check <img> totals/);
	assert.match(row.textContent, /Harbor API · 3 pts/);
	assert.doesNotMatch(row.textContent, /prerequisite|blocked|ready|claimable/i);
	assert.deepEqual(row.querySelectorAll("button").map(b => b.textContent), ["Drop"]);
	const button = row.querySelector("button")!;
	assert.ok(button.getAttribute("aria-label")?.includes(open.id));
	let question = "", confirmed = false;
	const posts: unknown[] = [];
	io.choose = async (q, choices) => { question = q; return confirmed ? choices[0]?.value : undefined; };
	io.post = async (path, body) => { posts.push([path, body]); return { ok: true, status: 200, body: {} }; };
	button.click();
	await Promise.resolve();
	assert.ok(question.includes(open.id));
	assert.deepEqual(posts, []);
	confirmed = true;
	button.click();
	await new Promise<void>(resolve => setImmediate(resolve));
	assert.deepEqual(posts, [["pool/drop", { item: open.id }]]);
});

const waitsOn = [
	{ link: "item:p_vc7amej333", state: "landed", blocking: false },
	{ link: "car:817d7ebf1", state: "open", blocking: true },
	{ link: "ticket:WEB-146", state: "unknown", blocking: true },
];

test("wait details replace rather than add to the legacy count and outlast the clock; an older snapshot restores the count", () => {
	const legacy = { ...open, after: 1 }, richer = { ...legacy, waitsOn, until: END };
	const { rows, clock, draw } = board([richer]);
	const row = rows()[0]!;
	const waits = () => row.querySelectorAll(".board-pool-waits li").map(li => li.children.map(el => el.textContent));
	assert.deepEqual(waits(), [["item:p_vc7amej333", "Landed", "Not blocking"], ["car:817d7ebf1", "Waiting", "Blocking"], ["ticket:WEB-146", "Unknown", "Blocking"]]);
	assert.doesNotMatch(row.textContent, /prerequisite|claimable|ready/i);
	assert.match(row.textContent, /Blocked until/);
	const before = waits();
	clock.advance(1000);
	assert.deepEqual(waits(), before);
	assert.equal(row.querySelector(".board-pool-limit"), null);
	assert.equal(row.querySelector(".board-pool-state")!.textContent, "Open");
	for (const previous of [legacy, { ...legacy, waitsOn: [] }]) {
		draw([previous]);
		assert.equal(row.querySelector(".board-pool-waits"), null);
		assert.match(row.textContent, /1 prerequisite/);
		assert.doesNotMatch(row.textContent, /blocking|landed|claimable|ready/i);
	}
});

test("claimed work keeps its holder, due and each wait's independent state and blocking flag in Traditional Chinese", () => {
	overwriteGetLocale(() => "zh-TW");
	const claimed = { ...open, kind: "standing" as const, state: "claimed" as const, holder: "01c9a2b3", due: END, until: END, waitsOn: [
		...waitsOn, { link: "car:a2e6a6c1e", state: "returned", blocking: true }, { link: "item:p_yeabcd3z4x", state: "dropped", blocking: true },
		{ link: "ticket:<img>", state: "unrecognized", blocking: false },
	] };
	const row = board([claimed]).rows()[0]!;
	assert.match(row.textContent, /01c9a2b3 已認領 · 常駐/);
	assert.match(row.textContent, /到期/);
	assert.doesNotMatch(row.textContent, /時間限制至/);
	assert.match(row.textContent, /等待條件/);
	assert.deepEqual(row.querySelectorAll(".board-pool-waits li").map(li => li.children.map(el => el.textContent)), [
		["item:p_vc7amej333", "已達成", "不阻擋"], ["car:817d7ebf1", "等待中", "阻擋中"], ["ticket:WEB-146", "未知", "阻擋中"],
		["car:a2e6a6c1e", "已退回", "阻擋中"], ["item:p_yeabcd3z4x", "已撤下", "阻擋中"], ["ticket:<img>", "未知", "不阻擋"],
	]);
	assert.equal(row.querySelector("img, a"), null);
});

test("binding adds a ticket to the focused row without renaming its references or changing the Drop target", async () => {
	const waiting = { ...open, id: "p_yeabcd3z4x", waitsOn: [{ link: `item:${open.id}`, state: "open", blocking: true }] };
	const { rows, draw } = board([open, waiting]);
	const first = rows()[0]!, drop = first.querySelector("button")!;
	drop.focus();
	const bound = { ...open, ticket: "API-284" };
	draw([bound, waiting]);
	assert.equal(rows().length, 2);
	assert.ok(rows()[0] === first && page.activeElement === drop);
	assert.equal(first.querySelector("code")!.textContent, open.id);
	assert.match(first.querySelector(".board-pool-ticket")?.textContent ?? "", /Ticket\s*API-284/);
	assert.match(rows()[1]!.textContent, new RegExp(`item:${open.id}`));
	assert.deepEqual(first.querySelectorAll("button").map(b => b.textContent), ["Drop"]);
	const posts: unknown[] = [];
	io.choose = async (q, choices) => { assert.ok(q.includes(open.id)); return choices[0]?.value; };
	io.post = async (path, body) => { posts.push([path, body]); return { ok: true, status: 200, body: {} }; };
	drop.click();
	await new Promise<void>(resolve => setImmediate(resolve));
	assert.deepEqual(posts, [["pool/drop", { item: open.id }]]);
	const literal = { ...bound, ticket: "<a>" };
	draw([literal]);
	assert.match(first.textContent, /<a>/);
	assert.equal(first.querySelector("a"), null);
	draw([open]);
	assert.equal(first.querySelector(".board-pool-ticket"), null);
});

test("completed prerequisites still count; binding a ticket keeps one row and Drop uses the original uid", async t => {
	const dir = mkdtempSync(join(tmpdir(), "sb-gui-pool-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const project = poolKey(dir).project, key = poolKey(project).key, common = { project, by: "boss", now: NOW };
	const parent = postItem(dir, { ...common, task: { subject: "First" } });
	const child = postItem(dir, { ...common, task: { subject: "Next" }, after: [parent.id] });
	claimItem(dir, key, parent.id, { by: "worker", now: NOW });
	assert.equal(finishItem(dir, key, parent.id, { n: 1, now: NOW })?.state, "done");
	const initial = poolRows(dir);
	assert.equal(initial[0]!.after, 1);
	// Only the legacy count is known on older servers. A richer view may list the waits instead.
	const [legacy] = board([{ ...open, id: child.id, after: initial[0]!.after }]).rows();
	assert.match(legacy!.textContent, /1 prerequisite/);
	assert.doesNotMatch(legacy!.textContent, /blocked|ready|claimable/i);
	const { rows, draw } = board(initial);
	assert.equal(rows()[0]!.dataset.item, child.id);
	const store = openStore(storeDirFor(project).dir);
	store.setBinding({ source: "linear", targets: ["API"] });
	store.transact(child.id, "sync", r => bindOp(r, { source: "linear", target: "API", id: "API-284" }, store.info()!, NOW) as WorkRecord);
	assert.equal(store.get(child.id)?.remote?.id, "API-284");
	draw(poolRows(dir));
	assert.equal(rows().length, 1);
	const [bound] = rows();
	assert.equal(bound!.dataset.item, child.id);
	assert.equal(bound!.querySelector("code")!.textContent, child.id);
	const posts: unknown[] = [];
	io.choose = async (_, choices) => choices[0]?.value;
	io.post = async (path, body) => { posts.push([path, body]); return { ok: true, status: 200, body: {} }; };
	bound!.querySelector(".board-pool-drop")!.click();
	await new Promise<void>(resolve => setImmediate(resolve));
	assert.deepEqual(posts, [["pool/drop", { item: child.id }]]);
});

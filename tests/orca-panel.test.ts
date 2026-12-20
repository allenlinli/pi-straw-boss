import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

// The SB Net sidebar panel of the Orca plugin (orca-plugin/panel.{html,css,js}). The panel is plain
// browser JavaScript with no build step, so the test loads the same file Orca serves.
const dir = fileURLToPath(new URL("../orca-plugin/", import.meta.url));
const specifier: string = pathToFileURL(`${dir}panel.js`).href;

type Status = "work" | "wait" | "done" | "idle" | "unk";
interface Row {
	key: string; kind: "project" | "worktree" | "agent" | "note"; depth: number; icon: string | null; name: string;
	status: Status | null; statusText: string | null; rollup: Status | null; expanded: boolean | null; current: boolean;
	disabled: boolean; actionable: boolean; label: string; title: string; guides: boolean[]; parent: string | null; id?: string;
}
interface View { lang: string; summary: string | null; notice: { title: string; detail: string } | null; empty: { title: string; body: string[] } | null; rows: Row[] }
interface Net { start(): void; dispose(): void; toggle(key: string): void; activate(key: string): boolean; view(): View }
interface Panel {
	createNet(deps: Record<string, unknown>): Net;
	navigate(rows: Row[], from: string | null, key: string): { focus?: string; toggle?: string; activate?: string } | null;
	mount(env: Record<string, unknown>): { dispose(): void };
}
const load = async (): Promise<Panel> => (await import(specifier)) as Panel;

type Agent = { id: string; name: string; role: string; status: string; verified: boolean; children?: Agent[]; task?: string; path?: string };
const ag = (id: string, role: string, status: string, children?: Agent[], verified = true): Agent => ({ id, name: id, role, status, verified, ...(children ? { children } : {}) });
// The approved frames' data: two projects, four pi, five subagents.
const main = () => ({
	projects: [
		{ id: "P1", name: "harbor-api", worktrees: [
			{ id: "W1", name: "feat/retry-queue-backoff", agents: [ag("retry queue", "pi", "working", [ag("retry-worker", "worker", "working"), ag("retry-review", "reviewer", "blocked"), ag("queue-scout", "scout", "done")])] },
			{ id: "W2", name: "main", agents: [ag("nightly jobs", "pi", "waiting")] },
		] },
		{ id: "P2", name: "lighthouse-web", worktrees: [
			{ id: "W3", name: "fix/checkout-uat", agents: [ag("checkout UAT", "pi", "working", [ag("cart-total-fix", "worker", "working"), ag("uat-review", "reviewer", "done")]), ag("cache layer", "pi", "blocked")] },
		] },
	],
	focused: "retry-review",
});

// A request the test settles by hand, in any order.
function bridge() {
	const calls: { name: string; input: unknown; resolve(v: unknown): void; reject(e: unknown): void }[] = [];
	const handlers = new Map<string, () => void>();
	const log: string[] = [];
	let unsubscribed = 0;
	const timers = new Map<number, { fn: () => void; ms: number }>();
	let tick = 0;
	let views: View[] = [];
	let clock = Date.UTC(2026, 11, 20, 6, 32);
	const deps = {
		request: (name: string, input: unknown) => { log.push(`request ${name}`); return new Promise((resolve, reject) => calls.push({ name, input, resolve, reject })); },
		on: (event: string, handler: () => void) => { log.push(`on ${event}`); handlers.set(event, handler); return () => { unsubscribed++; handlers.delete(event); }; },
		locale: "zh-TW",
		now: () => clock,
		setTimer: (fn: () => void, ms: number) => { timers.set(++tick, { fn, ms }); return tick; },
		clearTimer: (id: number) => { timers.delete(id); },
		onView: (v: View) => { views.push(v); },
	};
	return {
		deps, calls, log, timers, handlers,
		get unsubscribed() { return unsubscribed; },
		get last() { return views.at(-1)!; },
		get views() { return views; },
		reset() { views = []; },
		setClock(ms: number) { clock = ms; },
		emit(event: string) { handlers.get(event)?.(); },
		async settle() { for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r)); },
	};
}

const row = (v: View, name: string) => { const r = v.rows.find((x) => x.name === name); assert.ok(r, `row ${name}`); return r; };
const shown = (v: View) => v.rows.map((r) => `${"  ".repeat(r.depth)}${r.name}${r.status ? ` [${r.statusText}]` : ""}${r.rollup ? ` (${r.rollup})` : ""}`);

async function started(locale = "zh-TW") {
	const { createNet } = await load();
	const b = bridge();
	const net = createNet({ ...b.deps, locale });
	net.start();
	return { b, net };
}

test("the panel subscribes to net.changed before its first request and draws the approved main frame", async () => {
	const { b, net } = await started();
	assert.deepEqual(b.log, ["on net.changed", "request net.tree"]);
	assert.deepEqual(b.calls[0]!.input, {});
	b.calls[0]!.resolve(main());
	await b.settle();
	const v = net.view();
	assert.deepEqual(shown(v), [
		"harbor-api", "  feat/retry-queue-backoff", "    retry queue [執行中]", "      retry-worker [執行中]", "      retry-review [等你處理]", "      queue-scout [已完成]",
		"  main", "    nightly jobs [閒置]",
		"lighthouse-web", "  fix/checkout-uat", "    checkout UAT [執行中]", "      cart-total-fix [執行中]", "      uat-review [已完成]", "    cache layer [等你處理]",
	]);
	assert.equal(v.summary, "4 個 pi · 5 個子代理");
	assert.equal(v.notice, null);
	assert.equal(v.empty, null);
	assert.deepEqual(v.rows.map((r) => r.icon), ["folder", "branch", "bot", "wrench", "search", "binoculars", "branch", "bot", "folder", "branch", "bot", "wrench", "search", "bot"]);
	assert.deepEqual(v.rows.filter((r) => r.current).map((r) => r.name), ["retry-review"]);
	// Only verified agents can be clicked; projects and worktrees only open and close.
	assert.deepEqual(v.rows.filter((r) => r.actionable).map((r) => r.name), ["retry queue", "retry-worker", "retry-review", "queue-scout", "nightly jobs", "checkout UAT", "cart-total-fix", "uat-review", "cache layer"]);
	assert.equal(row(v, "harbor-api").expanded, true);
	assert.equal(row(v, "retry-worker").expanded, null);
	// The status reaches screen readers and the tooltip, since the narrow panel shows only the dot.
	assert.match(row(v, "retry-review").label, /retry-review.*等你處理/);
	assert.match(row(v, "retry-review").title, /等你處理/);
	// Indent guides: queue-scout closes the pi's and the worktree's subtrees, cache layer the project's.
	assert.deepEqual(row(v, "queue-scout").guides, [false, true, true]);
	assert.deepEqual(row(v, "retry-worker").guides, [false, false, false]);
	assert.deepEqual(row(v, "cache layer").guides, [true, true]);
	net.dispose();
});

test("an agent's task, path or other fields never reach the rows", async () => {
	const { b, net } = await started();
	const tree = main();
	const pi = tree.projects[0]!.worktrees[0]!.agents[0]!;
	Object.assign(pi, { task: "SECRET TASK", path: "/Users/x/secret", prompt: "SECRET PROMPT" });
	b.calls[0]!.resolve(tree);
	await b.settle();
	const text = JSON.stringify(net.view());
	assert.doesNotMatch(text, /SECRET|\/Users\/x/);
	net.dispose();
});

test("English locales get English text", async () => {
	const { b, net } = await started("en-US");
	b.calls[0]!.resolve(main());
	await b.settle();
	const v = net.view();
	assert.equal(v.lang, "en");
	assert.equal(v.summary, "4 pi · 5 subagents");
	assert.equal(row(v, "retry-review").statusText, "Needs you");
	assert.equal(row(v, "nightly jobs").statusText, "Idle");
	net.dispose();
	const empty = await started("en");
	empty.b.calls[0]!.resolve({ projects: [] });
	await empty.b.settle();
	assert.equal(empty.net.view().empty?.title, "No local pi yet");
	empty.net.dispose();
});

test("no pi at all shows the empty frame, with no rows and no summary", async () => {
	const { b, net } = await started();
	b.calls[0]!.resolve({ projects: [{ id: "P", name: "p", worktrees: [{ id: "W", name: "w", agents: [] }] }] });
	await b.settle();
	const v = net.view();
	assert.deepEqual(v.rows, []);
	assert.equal(v.summary, null);
	assert.deepEqual(v.empty, { title: "還沒有本機 pi", body: ["在 Orca 的終端啟動 pi 後，", "它和它派出的子代理會列在這裡。"] });
	net.dispose();
});

test("a pi whose pane cannot be verified is disabled, shows 無法核對, and withholds its subagents behind one note", async () => {
	const { b, net } = await started();
	const tree = main();
	tree.projects[1]!.worktrees[0]!.agents[0]!.verified = false;
	b.calls[0]!.resolve(tree);
	await b.settle();
	const v = net.view();
	const pi = row(v, "checkout UAT");
	assert.equal(pi.status, "unk");
	assert.equal(pi.statusText, "無法核對");
	assert.equal(pi.disabled, true);
	assert.equal(pi.actionable, false);
	assert.equal(pi.expanded, null);
	assert.ok(!v.rows.some((r) => r.name === "cart-total-fix" || r.name === "uat-review"));
	const note = v.rows[v.rows.indexOf(pi) + 1]!;
	assert.equal(note.kind, "note");
	assert.equal(note.name, "重啟後無法確認窗格，子代理暫不列出");
	assert.equal(note.depth, pi.depth + 1);
	assert.equal(v.summary, "4 個 pi · 3 個子代理");
	assert.equal(row(v, "cache layer").actionable, true);
	assert.equal(net.activate(pi.key), false);
	assert.equal(b.calls.length, 1);
	net.dispose();
});

test("a collapsed project shows the status that most needs you, and expansion survives a refresh", async () => {
	const { b, net } = await started();
	b.calls[0]!.resolve(main());
	await b.settle();
	const project = row(net.view(), "lighthouse-web");
	const pi = row(net.view(), "retry queue");
	net.toggle(project.key);
	net.toggle(pi.key);
	let v = net.view();
	assert.equal(row(v, "lighthouse-web").expanded, false);
	assert.equal(row(v, "lighthouse-web").rollup, "wait");
	assert.ok(!v.rows.some((r) => r.name === "cache layer" || r.name === "retry-worker"));
	// An expanded row and an agent's own row carry no rollup.
	assert.equal(row(v, "harbor-api").rollup, null);
	assert.equal(row(v, "retry queue").rollup, null);
	b.emit("net.changed");
	b.calls[1]!.resolve(main());
	await b.settle();
	v = net.view();
	assert.equal(row(v, "lighthouse-web").expanded, false);
	assert.equal(row(v, "retry queue").expanded, false);
	assert.ok(!v.rows.some((r) => r.name === "retry-worker"));
	net.toggle(project.key);
	assert.ok(net.view().rows.some((r) => r.name === "cache layer"));
	net.dispose();
});

test("changes arriving during a request are fetched after it, one at a time, so answers apply in order", async () => {
	const { b, net } = await started();
	b.emit("net.changed");
	b.emit("net.changed");
	assert.equal(b.calls.length, 1, "no second request while one is out");
	const first = main();
	first.focused = "retry-worker";
	b.calls[0]!.resolve(first);
	await b.settle();
	assert.equal(b.calls.length, 2, "one follow-up request for the changes heard meanwhile");
	const second = main();
	second.focused = "cache layer";
	b.calls[1]!.resolve(second);
	await b.settle();
	assert.deepEqual(net.view().rows.filter((r) => r.current).map((r) => r.name), ["cache layer"]);
	assert.equal(b.calls.length, 2);
	net.dispose();
});

test("a failed request keeps the last tree dimmed and disabled with the offline notice, retries, and recovers by itself", async () => {
	const { b, net } = await started();
	b.calls[0]!.resolve(main());
	await b.settle();
	b.setClock(Date.UTC(2026, 11, 20, 6, 50));
	b.emit("net.changed");
	b.calls[1]!.reject(Object.assign(new Error("ECONNREFUSED /Users/x/.pi/agent/sock"), { code: "unavailable" }));
	await b.settle();
	let v = net.view();
	const hhmm = new Date(Date.UTC(2026, 11, 20, 6, 32)).toTimeString().slice(0, 5);
	assert.deepEqual(v.notice, { title: "連不上 Straw Boss", detail: `顯示 ${hhmm} 的狀態，恢復後自動更新` });
	assert.doesNotMatch(JSON.stringify(v), /ECONNREFUSED|\/Users/);
	assert.equal(v.rows.length, 14, "the last known tree stays");
	assert.equal(v.summary, null);
	for (const r of v.rows) {
		assert.equal(r.actionable, false, r.name);
		assert.equal(r.current, false, r.name);
		assert.equal(r.disabled, r.kind === "agent", r.name);
	}
	assert.equal(net.activate(row(v, "retry-worker").key), false);
	assert.equal(b.calls.length, 2, "no focus request from a stale row");
	// Projects and worktrees still open and close.
	net.toggle(row(v, "harbor-api").key);
	assert.equal(row(net.view(), "harbor-api").expanded, false);
	net.toggle(row(v, "harbor-api").key);
	assert.equal(b.timers.size, 1, "a retry is scheduled");
	const [id, timer] = [...b.timers][0]!;
	b.timers.delete(id);
	timer.fn();
	assert.equal(b.calls.length, 3);
	b.calls[2]!.reject(new Error("still down"));
	await b.settle();
	const again = [...b.timers.values()];
	assert.equal(again.length, 1);
	assert.ok(again[0]!.ms > timer.ms, "the retry backs off");
	b.emit("net.changed");
	b.calls[3]!.resolve(main());
	await b.settle();
	v = net.view();
	assert.equal(v.notice, null);
	assert.equal(b.timers.size, 0, "recovery cancels the retry");
	assert.equal(row(v, "retry-worker").actionable, true);
	assert.equal(v.summary, "4 個 pi · 5 個子代理");
	net.dispose();
});

test("an offline answer from the worker keeps the panel's last tree; with none, it shows the notice alone", async () => {
	const { b, net } = await started();
	b.calls[0]!.resolve({ projects: [], offline: true });
	await b.settle();
	let v = net.view();
	assert.deepEqual(v.notice, { title: "連不上 Straw Boss", detail: "恢復後自動更新" });
	assert.equal(v.empty, null, "offline is not the empty frame");
	assert.deepEqual(v.rows, []);
	b.emit("net.changed");
	b.calls[1]!.resolve(main());
	await b.settle();
	b.emit("net.changed");
	b.calls[2]!.resolve({ ...main(), projects: [], offline: true });
	await b.settle();
	v = net.view();
	assert.equal(v.rows.length, 14);
	assert.ok(v.notice);
	assert.ok(v.rows.every((r) => !r.actionable && !r.current));
	net.dispose();
});

test("sb's idle reads 閒置, a verified agent of unknown state stays clickable as 狀態不明, and a repeated id draws one row", async () => {
	const { b, net } = await started();
	const tree = main();
	const agents = tree.projects[0]!.worktrees[1]!.agents;
	agents.push(ag("idle pi", "pi", "idle"), ag("odd pi", "pi", "unknown"), { ...ag("retry-worker", "pi", "done"), name: "twin" });
	b.calls[0]!.resolve(tree);
	await b.settle();
	const v = net.view();
	assert.equal(row(v, "idle pi").statusText, "閒置");
	const odd = row(v, "odd pi");
	assert.equal(odd.status, "unk");
	assert.equal(odd.statusText, "狀態不明");
	assert.equal(odd.actionable, true);
	assert.ok(!v.rows.some((r) => r.name === "twin"), "the second row with an id already shown is dropped");
	assert.equal(new Set(v.rows.map((r) => r.key)).size, v.rows.length);
	net.dispose();
});

test("a malformed answer counts as a failure, not as an empty net", async () => {
	const { b, net } = await started();
	b.calls[0]!.resolve({ nope: true });
	await b.settle();
	assert.ok(net.view().notice);
	assert.equal(net.view().empty, null);
	net.dispose();
});

test("a click on a verified agent sends only net.focus with its id, and the answer leads to a refetch, never a guess", async () => {
	const { b, net } = await started();
	b.calls[0]!.resolve(main());
	await b.settle();
	const worker = row(net.view(), "retry-worker");
	assert.equal(net.activate(worker.key), true);
	assert.equal(b.calls[1]!.name, "net.focus");
	assert.deepEqual(b.calls[1]!.input, { id: "retry-worker" });
	b.calls[1]!.resolve({ focused: false });
	await b.settle();
	assert.deepEqual(net.view().rows.filter((r) => r.current).map((r) => r.name), ["retry-review"], "a refusal moves nothing");
	assert.equal(b.calls[2]!.name, "net.tree", "a refusal refetches");
	b.calls[2]!.resolve(main());
	await b.settle();
	assert.equal(net.activate(worker.key), true);
	b.calls[3]!.reject(new Error("timeout"));
	await b.settle();
	assert.equal(b.calls[4]!.name, "net.tree", "a failed focus refetches");
	b.calls[4]!.resolve(main());
	await b.settle();
	// Projects and worktrees send nothing.
	assert.equal(net.activate(row(net.view(), "harbor-api").key), false);
	assert.equal(net.activate("no such row"), false);
	assert.equal(b.calls.length, 5);
	net.dispose();
});

test("an older focus answer is ignored once a newer click is out", async () => {
	const { b, net } = await started();
	b.calls[0]!.resolve(main());
	await b.settle();
	net.activate(row(net.view(), "retry-worker").key);
	net.activate(row(net.view(), "queue-scout").key);
	b.calls[1]!.resolve({ focused: false });
	await b.settle();
	assert.equal(b.calls.length, 3, "the stale answer starts nothing");
	b.calls[2]!.resolve({ focused: true });
	await b.settle();
	assert.equal(b.calls[3]!.name, "net.tree");
	b.calls[3]!.resolve(main());
	net.dispose();
});

test("after dispose the panel unsubscribes, cancels its retry, and late answers draw nothing", async () => {
	const { b, net } = await started();
	b.calls[0]!.reject(new Error("down"));
	await b.settle();
	assert.equal(b.timers.size, 1);
	b.emit("net.changed");
	net.dispose();
	assert.equal(b.unsubscribed, 1);
	assert.equal(b.timers.size, 0);
	b.reset();
	b.calls[1]?.resolve(main());
	await b.settle();
	assert.equal(b.views.length, 0);
});

test("keyboard: arrows walk the visible rows, Right/Left open, close and move between parent and child, Enter acts", async () => {
	const { navigate } = await load();
	const { b, net } = await started();
	b.calls[0]!.resolve(main());
	await b.settle();
	const rows = net.view().rows;
	const k = (name: string) => row(net.view(), name).key;
	assert.deepEqual(navigate(rows, k("harbor-api"), "ArrowDown"), { focus: k("feat/retry-queue-backoff") });
	assert.deepEqual(navigate(rows, k("harbor-api"), "ArrowUp"), null);
	assert.deepEqual(navigate(rows, k("cache layer"), "ArrowDown"), null);
	assert.deepEqual(navigate(rows, k("retry-review"), "Home"), { focus: k("harbor-api") });
	assert.deepEqual(navigate(rows, k("retry-review"), "End"), { focus: k("cache layer") });
	assert.deepEqual(navigate(rows, k("harbor-api"), "ArrowRight"), { focus: k("feat/retry-queue-backoff") });
	assert.deepEqual(navigate(rows, k("harbor-api"), "ArrowLeft"), { toggle: k("harbor-api") });
	assert.deepEqual(navigate(rows, k("retry-review"), "ArrowLeft"), { focus: k("retry queue") });
	assert.deepEqual(navigate(rows, k("retry-review"), "ArrowRight"), null);
	assert.deepEqual(navigate(rows, k("retry-review"), "Enter"), { activate: k("retry-review") });
	assert.deepEqual(navigate(rows, k("retry queue"), " "), { activate: k("retry queue") });
	assert.deepEqual(navigate(rows, k("main"), "Enter"), { toggle: k("main") });
	assert.deepEqual(navigate(rows, null, "ArrowDown"), { focus: k("harbor-api") });
	assert.equal(navigate(rows, k("main"), "a"), null);
	net.toggle(k("lighthouse-web"));
	assert.deepEqual(navigate(net.view().rows, k("lighthouse-web"), "ArrowRight"), { toggle: k("lighthouse-web") });
	// A disabled agent can be reached but not acted on; the note row is skipped.
	const tree = main();
	tree.projects[1]!.worktrees[0]!.agents[0]!.verified = false;
	b.emit("net.changed");
	b.calls[1]!.resolve(tree);
	await b.settle();
	net.toggle(k("lighthouse-web"));
	const rows2 = net.view().rows;
	assert.deepEqual(navigate(rows2, k("checkout UAT"), "ArrowDown"), { focus: k("cache layer") });
	assert.equal(navigate(rows2, k("checkout UAT"), "Enter"), null);
	net.dispose();
});

// ---- the DOM layer, on a minimal stand-in for the frame's document -------------------------------

class Node_ {
	children: Node_[] = [];
	parentNode: Node_ | null = null;
	attrs = new Map<string, string>();
	listeners = new Map<string, ((e: unknown) => void)[]>();
	style = { props: new Map<string, string>(), setProperty(k: string, v: string) { this.props.set(k, v); } };
	text = "";
	readonly doc: Doc;
	readonly tagName: string;
	constructor(doc: Doc, tagName: string) { this.doc = doc; this.tagName = tagName; }
	setAttribute(k: string, v: string) { this.attrs.set(k, String(v)); }
	getAttribute(k: string) { return this.attrs.get(k) ?? null; }
	removeAttribute(k: string) { this.attrs.delete(k); }
	append(...nodes: Node_[]) { for (const n of nodes) { n.parentNode = this; this.children.push(n); } }
	appendChild(n: Node_) { this.append(n); return n; }
	replaceChildren(...nodes: Node_[]) { this.children = []; this.text = ""; this.append(...nodes); }
	addEventListener(type: string, fn: (e: unknown) => void) { this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]); }
	removeEventListener(type: string, fn: (e: unknown) => void) { this.listeners.set(type, (this.listeners.get(type) ?? []).filter((f) => f !== fn)); }
	focus() { this.doc.activeElement = this; this.doc.focusCalls++; }
	set textContent(v: string) { this.children = []; this.text = String(v); }
	get textContent(): string { return this.text + this.children.map((c) => c.textContent).join(""); }
	get innerHTML(): string { throw new Error("innerHTML is not used"); }
	set innerHTML(_v: string) { throw new Error("innerHTML is not used"); }
	*walk(): Generator<Node_> { yield this; for (const c of this.children) yield* c.walk(); }
	dispatch(type: string, extra: Record<string, unknown> = {}) {
		let prevented = false;
		const e = { type, target: this, key: extra.key, preventDefault() { prevented = true; }, ...extra };
		for (let n: Node_ | null = this; n; n = n.parentNode) for (const fn of n.listeners.get(type) ?? []) fn(e);
		return prevented;
	}
}
class Doc {
	activeElement: Node_ | null = null;
	focusCalls = 0;
	frameFocused = true;
	hasFocus() { return this.frameFocused; }
	documentElement = new Node_(this, "html");
	app = new Node_(this, "main");
	createElement(tag: string) { return new Node_(this, tag); }
	createElementNS(_ns: string, tag: string) { return new Node_(this, tag); }
	getElementById(id: string) { return id === "app" ? this.app : null; }
}

async function mounted(locale = "zh-TW") {
	const { mount } = await load();
	const doc = new Doc();
	const b = bridge();
	const events = new Map<string, () => void>();
	const orca = {
		locale,
		plugin: {
			request: (name: string, input: unknown, opts: unknown) => { assert.ok(opts && typeof opts === "object"); return b.deps.request(name, input); },
			on: (event: string, handler: () => void) => { events.set(event, handler); return { dispose() { events.delete(event); } }; },
		},
	};
	const panel = mount({ doc, orca, now: b.deps.now, setTimer: b.deps.setTimer, clearTimer: b.deps.clearTimer });
	const rows = () => [...doc.app.walk()].filter((n) => n.getAttribute("role") === "treeitem");
	const byName = (name: string) => { const r = rows().find((n) => n.getAttribute("aria-label")?.startsWith(name)); assert.ok(r, name); return r; };
	return { doc, b, events, panel, rows, byName };
}

test("the page draws rows as text, marks the tree for assistive tech, and a click sends the focus request", async () => {
	const m = await mounted();
	assert.ok(m.events.has("net.changed"));
	assert.equal(m.doc.documentElement.getAttribute("lang"), "zh-TW");
	const tree = main();
	const evil = "<img src=x onerror=alert(1)>";
	tree.projects[0]!.name = evil;
	m.b.calls[0]!.resolve(tree);
	await m.b.settle();
	const all = [...m.doc.app.walk()];
	assert.ok(all.some((n) => n.text === evil), "a name is text, never markup");
	assert.ok(all.some((n) => n.text === "4 個 pi · 5 個子代理"));
	assert.ok(all.some((n) => n.getAttribute("role") === "tree"));
	assert.equal(m.rows().length, 14);
	const review = m.byName("retry-review");
	assert.equal(review.getAttribute("aria-current"), "true");
	assert.equal(review.getAttribute("aria-level"), "4");
	assert.equal(m.byName(evil).getAttribute("aria-expanded"), "true");
	assert.equal(m.rows().filter((r) => r.getAttribute("tabindex") === "0").length, 1, "one row in the tab order");
	// A click anywhere in a verified agent's row focuses its pane.
	const worker = m.byName("retry-worker");
	worker.children.at(-1)!.dispatch("click");
	assert.equal(m.b.calls[1]!.name, "net.focus");
	assert.deepEqual(m.b.calls[1]!.input, { id: "retry-worker" });
	assert.equal(worker.getAttribute("tabindex"), "0", "the clicked row takes the tab stop at once");
	assert.equal(m.rows().filter((r) => r.getAttribute("tabindex") === "0").length, 1);
	// A click on a project row folds it; nothing is sent.
	m.byName(evil).dispatch("click");
	assert.equal(m.rows().length, 7);
	assert.equal(m.b.calls.length, 2);
	m.panel.dispose();
	assert.equal(m.events.size, 0);
});

test("the page moves keyboard focus with the arrows and keeps it on the same row across a redraw", async () => {
	const m = await mounted();
	m.b.calls[0]!.resolve(main());
	await m.b.settle();
	const first = m.rows()[0]!;
	first.focus();
	assert.equal(first.dispatch("keydown", { key: "ArrowDown" }), true);
	assert.equal(m.doc.activeElement?.getAttribute("aria-label")?.startsWith("feat/retry-queue-backoff"), true);
	m.doc.activeElement!.dispatch("keydown", { key: "ArrowDown" });
	m.doc.activeElement!.dispatch("keydown", { key: "Enter" });
	assert.deepEqual(m.b.calls[1]!.input, { id: "retry queue" });
	m.b.calls[1]!.resolve({ focused: true });
	await m.b.settle();
	m.b.calls[2]!.resolve(main());
	await m.b.settle();
	assert.equal(m.doc.activeElement?.getAttribute("aria-label")?.startsWith("retry queue"), true, "focus survives the redraw");
	assert.equal(m.doc.activeElement?.getAttribute("tabindex"), "0");
	m.panel.dispose();
});

test("a redraw after a click never pulls the keyboard back from the pane Orca focused", async () => {
	const m = await mounted();
	m.b.calls[0]!.resolve(main());
	await m.b.settle();
	const worker = m.byName("retry-worker");
	worker.focus();
	worker.dispatch("click");
	// Orca moves focus to the terminal: the frame loses it, its activeElement stays the row.
	m.doc.frameFocused = false;
	const calls = m.doc.focusCalls;
	m.b.calls[1]!.resolve({ focused: true });
	await m.b.settle();
	m.b.calls[2]!.resolve(main());
	await m.b.settle();
	m.events.get("net.changed")!();
	m.b.calls[3]!.resolve(main());
	await m.b.settle();
	assert.equal(m.doc.focusCalls, calls, "no focus() while the frame is not focused");
	m.panel.dispose();
});

test("offline and stale rows are disabled for assistive tech too", async () => {
	const m = await mounted("en");
	m.b.calls[0]!.resolve(main());
	await m.b.settle();
	m.events.get("net.changed")!();
	m.b.calls[1]!.reject(new Error("down"));
	await m.b.settle();
	const all = [...m.doc.app.walk()];
	assert.ok(all.some((n) => n.text === "Can't reach Straw Boss"));
	assert.equal(m.byName("retry-worker").getAttribute("aria-disabled"), "true");
	m.byName("retry-worker").dispatch("click");
	assert.equal(m.b.calls.length, 2);
	m.panel.dispose();
});

test("the page is self-contained: local files only, no markup from data, no logs or inputs, status colours per theme", () => {
	const html = readFileSync(`${dir}panel.html`, "utf8");
	const css = readFileSync(`${dir}panel.css`, "utf8");
	const js = readFileSync(`${dir}panel.js`, "utf8");
	assert.doesNotMatch(html + css + js, /https?:\/\/(?!www\.w3\.org\/)/, "no network address");
	assert.match(html, /<script type="module" src="\.\/panel\.js"><\/script>/);
	assert.match(html, /<link rel="stylesheet" href="\.\/panel\.css">/);
	assert.doesNotMatch(html, /<script>/, "no inline script");
	assert.doesNotMatch(js, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/);
	assert.doesNotMatch(js, /console\.|localStorage|<input|<textarea|terminal\.|sendText/);
	assert.doesNotMatch(html, /<input|<textarea|<button/);
	for (const symbol of ["folder", "branch", "bot", "wrench", "search", "binoculars", "chev-down", "chev-right", "warn", "network"]) assert.match(html, new RegExp(`<symbol id="i-${symbol}"`));
	// Fixed status colours from the approved frames, by Orca's light and dark class on <html>.
	for (const colour of ["#f2c14e", "#f47c9c", "#5fcf8f", "#d99a0b", "#d6336c", "#2b9a5b"]) assert.ok(css.includes(colour), colour);
	assert.match(css, /html\.light/);
	assert.match(css, /--orca-accent/);
	assert.match(css, /--orca-ring/);
	assert.match(css, /--orca-font-sans/);
	assert.match(css, /max-width:\s*239/);
	assert.match(css, /text-overflow:\s*ellipsis/);
	assert.match(css, /height:\s*26px/);
});

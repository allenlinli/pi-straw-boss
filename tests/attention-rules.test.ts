import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { registerHooks } from "node:module";
import { test } from "node:test";
import type { Alert } from "../gui/alerts.ts";
import type { AskView } from "../src/asktypes.ts";
import type { Base, BossWait, Net, RunDialog } from "../src/net.ts";
import { El, page, sessionGlobals } from "./fake-dom.ts";

sessionGlobals();
const gui = new URL("../gui/", import.meta.url), edges = new Map<string, Set<string>>();
const hook = registerHooks({ resolve(specifier, context, next) {
	const resolved = next(specifier, context);
	if (context.parentURL?.startsWith(gui.href)) {
		const from = context.parentURL.slice(gui.href.length);
		edges.set(from, (edges.get(from) ?? new Set()).add(specifier));
	}
	return resolved;
} });
const { alertsOf, arrivals, rankOf, ownOpenings } = await import("../gui/alerts.ts");
const { waitingOf } = await import("../gui/units.ts");
const { waitAlerts, waitAge, waitLine } = await import("../gui/waits.ts");
const { withRuns } = await import("../gui/cardalerts.ts");
const { askAlert } = await import("../gui/asklist.ts");
const { mountNotify } = await import("../gui/notify.ts");
hook.deregister();

test("the three wait paths use one key encoder; ranking, arrivals and delivery share its pure rules", () => {
	const encoders = readdirSync(gui).filter(file => file.endsWith(".ts")).flatMap(file =>
		[...readFileSync(new URL(file, gui), "utf8").matchAll(/`wait\\u001f/g)].map(() => file));
	assert.equal(encoders.length, 1, `wait key encoders: ${encoders.join(", ")}`);
	const owner = encoders[0]!;
	for (const file of ["waits.ts", "cardalerts.ts", "asklist.ts", "units.ts", "alerts.ts", "notify.ts"]) {
		assert.ok(edges.get(file)?.has(`./${owner}`), `${file} uses ${owner}`);
	}
	assert.deepEqual([...(edges.get(owner) ?? [])].filter(path => path !== "../src/waitlapse.ts"), [], "no renderer, locale, audio, or server runtime");
});

test("neither the ranking nor delivery adapters decide whether a pending dialog takes precedence", () => {
	const local = ["units.ts", "notify.ts"].filter(file => /\.mark\s*===\s*"waiting"\s*\|\|\s*\w+\.pending/.test(readFileSync(new URL(file, gui), "utf8")));
	assert.deepEqual(local, []);
});

const now = Date.parse("2026-12-18T12:00:00Z"), hour = 3_600_000;
const wait = (age = 0): BossWait => ({ id: "W1", text: "Release?", at: new Date(now - age).toISOString() });
const tower = (...bossWaits: BossWait[]): Base["tower"] => ({
	name: "Tower", key: "tower", control: true, mark: "idle", subs: [],
	service: { state: "standing", queued: 0, notices: [], parked: [], allyRuns: [], memory: { rev: 1, standing: 0, decisions: 0, waits: bossWaits.length, proposals: [], bossWaits } },
});
const snapshot = (...items: Alert[]) => new Map(items.map(a => [a.key, a]));

test("a row and a run find the same wait; only a head run falls back to the head, after its workspace", () => {
	const row: AskView = { id: "a", n: 1, kind: "link", subject: "Release?", asker: "box", where: "", since: now, ws: "east:1", wait: "W1", unit: "tower" };
	const dialog: RunDialog = { key: "d", workspace: "other", title: "Release?", method: "confirm", run: "head", wait: { workspace: "east:1", id: "W1" } };
	const east = waitAlerts("east:1", tower(wait()), now)[0]!, head = waitAlerts("@head", tower(wait()), now)[0]!;
	assert.equal(east.key, "wait\u001feast:1\u001fW1");
	assert.equal(askAlert(row), east.key);
	assert.equal(askAlert({ ...row, ws: "" }), row.unit);
	assert.equal(askAlert({ ...row, wait: undefined }), row.unit);
	assert.equal(askAlert({ ...row, ws: undefined, unit: undefined }), undefined);
	const asked = (d: RunDialog, ...items: Alert[]) => [...withRuns(snapshot(...items), undefined, [d], now).values()].map(a => [a.key, a.wait?.asked]);
	assert.deepEqual(asked(dialog, head, east), [[head.key, undefined], [east.key, true]]);
	assert.deepEqual(asked(dialog, head), [[head.key, true]]);
	assert.deepEqual(asked({ ...dialog, run: "local" }, head), [[head.key, undefined]]);
	assert.equal(head.wait?.asked, undefined, "the source snapshot did not change");
});

test("a future wait is fresh, an unreadable date is neither fresh nor stale, and one day is stale", () => {
	const invalid = { ...wait(), at: "bad" }, before = wait(24 * hour - 1), day = wait(24 * hour), locale = { locale: "zh-TW" } as const;
	const due = (w: BossWait) => waitAlerts("w", tower(w), now).length;
	assert.deepEqual([wait(-1), invalid, before, day].map(due), [1, 0, 1, 0]);
	assert.deepEqual([invalid, wait(hour - 1), wait(hour), before, day].map(w => waitAge(w.at, now, locale)), [undefined, undefined, "1 小時", "23 小時", "1 天"]);
	assert.equal(waitLine(invalid, now, locale), waitLine(wait(), now, locale));
	assert.match(waitLine(day, now, locale), /可能已過時/);
	for (const flags of [{ parked: true }, { listed: true }, { answered: "yes" }, { state: "resolved" }] as const) assert.equal(due({ ...wait(), ...flags }), 0);
});

const item = (key: string, mark: Alert["mark"], callId?: string): Alert => ({ key, mark, name: key, ws: "w", role: "main", at: now, pending: callId ? { callId, tool: "ask" } : undefined });
const keys = (items: Alert[]) => items.map(a => a.key);

test("initial questions, later notices and same-mark dialog changes are different transitions", () => {
	const current = snapshot(item("f", "done"), item("p", "error", "dialog"), item("i", "idle"), item("q", "waiting"), item("e", "error"));
	assert.deepEqual(keys(arrivals(undefined, current)), ["p", "q"]);
	assert.deepEqual(keys(waitingOf(current.values())), ["p", "q"]);
	assert.deepEqual(keys(arrivals(new Map(), current)), ["f", "p", "q", "e"]);
	const next = snapshot(item("f", "done", "new"), item("p", "error", "replacement"), item("i", "working"), item("q", "working", "dialog"), item("e", "done"));
	assert.deepEqual(keys(arrivals(current, next)), ["f", "q", "e"]);
	assert.deepEqual(arrivals(next, snapshot(item("f", "done"), item("p", "error"))), [], "losing the dialog does not reannounce its old mark");
});

test("system notifications keep input order; a dialog overrides even a finished or failed mark", t => {
	const notices: [string, boolean][] = [];
	class Note { static permission = "granted"; constructor(_name: string, options: NotificationOptions) { notices.push([options.tag!, options.silent!]); } }
	const { hidden, getElementById } = page, { Notification, addEventListener } = globalThis;
	t.after(() => { Object.assign(page, { hidden, getElementById }); Object.assign(globalThis, { Notification, addEventListener }); });
	Object.assign(page, { hidden: true, getElementById: () => new El("button") });
	Object.assign(globalThis, { Notification: Note, addEventListener: page.addEventListener });
	const batch = [item("f", "done"), item("p", "error", "d"), item("i", "idle"), item("q", "waiting"), item("e", "error"), item("d", "done", "d")];
	mountNotify(() => {}, "clip").signal(batch);
	assert.deepEqual(notices, [["f", true], ["p", false], ["q", false], ["e", true], ["d", false]]);
	assert.deepEqual(batch.map(rankOf), [1, 0, 1, 0, 1, 0]);
});

test("monitor reruns and changed trust digests arrive again; this page's own opening stays inline", t => {
	ownOpenings.add("mine");
	t.after(() => { ownOpenings.delete("mine"); });
	const read = (at: number, digest: string) => {
		const unit = tower()!;
		unit.monitors = [{ id: "m", status: "stale", what: "check", at, lines: 0 }];
		const ask = { id: "ask", folder: "/p", digest, agents: [], found: [] };
		const net: Net = { bases: [{ id: "w", label: "W", mark: "idle", tower: unit, tabs: [], outside: [], outposts: [] }], trust: [ask, { ...ask, folder: "/local", opening: "mine" }] };
		return alertsOf(net, now);
	};
	const first = read(1, "A");
	assert.deepEqual(keys(arrivals(undefined, first)), ["trust\u001f/p\u001fA"]);
	assert.deepEqual(arrivals(first, read(1, "A")), []);
	assert.deepEqual(keys(arrivals(first, read(2, "B"))), ["tower\u001fmonitor:m:2", "trust\u001f/p\u001fB"]);
});

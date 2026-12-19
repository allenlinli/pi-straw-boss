import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { El, page } from "./fake-dom.ts";
import type { Net, Unit } from "../src/net.ts";
import type { Answer } from "../gui/post.ts";
import { alertsOf } from "../gui/alerts.ts";
import { OUTCOME_MS } from "../gui/zenmodel.ts";
import { FADE_MS, LINE_MS, mountLine } from "../gui/zenlines.ts";
import { mountZen } from "../gui/zen.ts";
import { waitActions } from "../gui/asks.ts";
import { waitCard } from "../gui/waitcard.ts";
import { confirmPanel } from "../gui/zendecide.ts";
import { showResult } from "../gui/zenresult.ts";

function scene(still = false) {
	let now = 10_000;
	const timers = new Map<() => void, number>(), posts: Record<string, unknown>[] = [];
	const later = (fn: () => void, ms: number) => (timers.set(fn, now + ms), () => void timers.delete(fn));
	const advance = (ms: number) => {
		now += ms;
		for (const [fn, due] of timers) if (due <= now) (timers.delete(fn), fn());
	};
	const root = new El("section");
	page.body.replaceChildren(root);
	let resolve!: (r: Answer) => void;
	const z = mountZen(root as unknown as HTMLElement, {
		now: () => now, later, still: () => still, random: () => 0, remote: false, label: () => "Harbor", online: () => true,
		post: () => (_action, body) => (posts.push(body), new Promise<Answer>((done) => (resolve = done))),
		trust: () => new Promise<Answer>((done) => (resolve = done)),
		data: () => ({ latest: async () => ({ items: [] }), older: async () => ({ items: [] }), entry: async () => undefined }), recent: async () => [], debug() {}, sound() {}, watch() {}, leave() {}, remind() {}, terminals: async () => { throw new Error("unexpected terminal"); },
		fs: { doc: { documentElement: {}, addEventListener() {} }, standalone: () => false, touch: () => false, seen: { getItem: () => "1", setItem() {} }, later },
	});
	const feed = (keys = ["a", "b"]) => {
		const units: Unit[] = keys.map((key) => ({ id: key, key, role: "main", name: key, mark: "waiting", control: true, subs: [], pending: { callId: key, tool: "robot_hand", answer: { dialog: key, digest: "1".repeat(64), cancel: true, select: { title: "Which?", choices: [{ label: "One" }, { label: "Two" }] } } } }));
		const n: Net = { bases: [{ id: "w", label: "Harbor", mark: "idle", tabs: [{ id: "t", label: "t", units }], tower: null, outposts: [], outside: [] }] };
		z.net(alertsOf(n, now), n);
	};
	const settle = () => new Promise<void>((done) => setImmediate(done));
	const reply = (outcome = "accepted") => (resolve({ ok: true, status: 200, body: { outcome } }), settle());
	feed();
	z.show();
	z.key("talk");
	return { z, root, posts, feed, reply, advance, later, card: () => root.querySelector(".zen-card:not([data-gone])")! };
}

test("a slow local answer survives snapshots, folds once around the pick, then gives the next card a fresh entrance", async () => {
	const r = scene(), card = r.card(), [first, second] = card.querySelectorAll(".ask-opt"), send = card.querySelector(".ask-send")!;
	second!.click();
	assert.equal(card.dataset.result, undefined, "a pick alone still waits for Send");
	send.click(); send.click();
	assert.equal(r.posts.length, 1);
	r.advance(OUTCOME_MS * 2);
	r.feed(["b"]); // the snapshot can arrive before the POST response
	assert.equal(card.dataset.result, undefined);
	assert.equal(card.querySelector(".zen-out")!.textContent, "", "no false answered-elsewhere flash");
	await r.reply();
	assert.equal(card.dataset.result, "fade");
	assert.ok(card.hasAttribute("inert"));
	assert.ok(second!.hasAttribute("data-picked") && first!.hasAttribute("data-dismiss"));
	r.advance(480);
	r.feed(["b"]); r.z.refresh();
	assert.equal(card.dataset.result, "fade", "room for a slow fade");
	r.advance(220);
	assert.equal(card.dataset.result, "fit", "the fold follows the fade even across fresh renders");
	assert.equal(card.dataset.gone, undefined);
	r.advance(OUTCOME_MS - 700 + 15);
	assert.equal(card.dataset.gone, "");
	assert.equal(r.card().querySelector(".zen-who")!.textContent, "b");
	assert.equal(r.card().querySelector("[data-picked]"), null);
	assert.equal(r.card().dataset.result, undefined);
	assert.equal(r.card().dataset.chain, "");
	assert.equal(r.root.querySelector(".zen-circle"), null);
});

test("the frame and surviving option move together from their actual positions, with no text scaling", async () => {
	const r = scene(), card = r.card(), second = card.querySelectorAll(".ask-opt")[1]!;
	const fit = () => card.dataset.result === "fit";
	const frames = new Map<El, PropertyIndexedKeyframes>();
	for (const el of [second, card]) Object.assign(el, { animate: (values: PropertyIndexedKeyframes) => frames.set(el, values) });
	const rect = (top: number, height: number) => ({ left: 30, right: 530, width: 500, top, bottom: top + height, height });
	card.getBoundingClientRect = () => fit() ? rect(200, 300) : rect(100, 500);
	second.getBoundingClientRect = () => fit() ? rect(340, 50) : rect(330, 50);
	second.click(); card.querySelector(".ask-send")!.click();
	await r.reply();
	assert.equal(frames.get(card)?.height, undefined, "no resize until alternatives fade away");
	r.advance(660);
	assert.deepEqual(frames.get(card)?.height, ["500px", "300px"]);
	assert.deepEqual(frames.get(second)?.transform, ["translate(0px, 90px)", "translate(0, 0)"]);
});

// Displacements measured on a 390 × 844 phone. A word can travel with its row or by itself,
// but never both. Check its first frame through every ancestor, including a picked button.
function checkFold(r: ReturnType<typeof scene>, direct: El | null, offsets: Record<string, number>) {
	const card = r.card(), frames = new Map<El, PropertyIndexedKeyframes>();
	const rows = Object.entries(offsets).map(([selector, y]) => {
		const row = card.querySelector(selector);
		assert.ok(row, selector);
		return { row, selector, y };
	});
	for (const el of [card, ...card.querySelectorAll("*")]) {
		const dy = rows.find(({ row }) => row.contains(el))?.y ?? 0;
		el.getBoundingClientRect = () => {
			const top = 100 + (card.dataset.result === "fit" ? 0 : dy);
			return { left: 12, right: 378, width: 366, top, bottom: top + 44, height: 44 };
		};
		Object.assign(el, { animate: (values: PropertyIndexedKeyframes) => frames.set(el, values) });
	}
	showResult(card as unknown as HTMLElement, direct as unknown as HTMLElement | null, r.later, () => false);
	r.advance(660);
	for (const { row, selector, y } of rows) {
		const moves = [];
		for (let el: El | undefined = row; el && el !== card; el = el.parent) {
			const move = frames.get(el)?.transform;
			if (move) moves.push(move);
		}
		assert.deepEqual(moves, [[`translate(0px, ${y}px)`, "translate(0, 0)"]], selector);
	}
}

for (const more of [false, true]) test(`a wait keeps every line in place when the fold removes Copy${more ? " and More" : ""}`, () => {
	const r = scene(), card = r.card();
	const panel = waitCard({
		host: "zen", actions: waitActions({ ws: "w", id: "W2", tower: "t" }, async () => { throw new Error("unexpected send"); }),
		wait: { id: "W2", text: "Check the output.", at: new Date().toISOString(), card: {
			type: "action", lang: "en", happened: more ? "A long report. ".repeat(10) : "Ready.", do: "Check the output.", command: "ls -l export.txt", after: "The tower records the result.",
		} },
	});
	card.querySelector(".zen-answer")!.replaceChildren(panel.el as unknown as El);
	card.querySelector('[data-act="done"]')!.click();
	const shift = more ? 92 : 46;
	checkFold(r, null, {
		...(more ? { '[data-part="do"]': 46, ".ask-q": 46, ".wc-cmd": 46 } : {}),
		".wc-norun": shift, '[data-part="after"]': shift, '[data-part="after"] .wc-text': shift, ".ask-opt": shift, ".ask-opt b": shift,
	});
});

test("a scrolled confirmation keeps the title, source and arguments in step with the answer when the scroll range shrinks", () => {
	const r = scene(), card = r.card();
	const panel = confirmPanel({ dialogId: "dc1", team: "t1", from: "dev-b", fromLabel: "Harbor", fromShort: "b1c2", digest: "e".repeat(64), tool: "bash", args: "echo page\n".repeat(12), tower: "t", at: 1_000_000 }, async () => { throw new Error("unexpected send"); });
	card.querySelector(".zen-answer")!.replaceChildren(panel.el as unknown as El);
	card.querySelector(".zen-said")!.textContent = "Confirm the call?";
	checkFold(r, card.querySelector(".pair-btn"), { ".zen-who": -66, ".zen-meta": -66, ".zen-said": -66, ".zen-args": -66, ".pair-btn": -66, ".zen-head-note": -66 });
});

test("a refused answer never folds; on retry Cancel wins over the radio that was checked", async () => {
	const r = scene(), card = r.card();
	card.querySelector(".ask-opt")!.click(); card.querySelector(".ask-send")!.click();
	await r.reply("rejected");
	r.advance(OUTCOME_MS * 2);
	assert.equal(card.dataset.result, undefined);
	assert.equal(card.hasAttribute("inert"), false);
	card.querySelector(".ask-cancel")!.click();
	await r.reply();
	assert.ok(card.querySelector(".ask-cancel[data-picked]"));
	assert.ok(card.querySelectorAll(".ask-opt").every((x) => x.hasAttribute("data-dismiss")));
});

test("a direct decision marks the button actually pressed, not the initially focused button", async () => {
	const r = scene();
	r.card().querySelector(".zen-skip")!.click();
	r.feed([]);
	r.advance(4000);
	const n: Net = { bases: [], trust: [{ id: "tr", digest: "d".repeat(64), folder: "/work/harbor", found: [], agents: [] }] };
	r.z.net(alertsOf(n, 20000), n);
	r.z.key("talk");
	const card = r.card();
	card.querySelector('[data-choice="once"]')!.click();
	await r.reply();
	assert.equal(card.querySelector("[data-picked]")?.dataset.choice, "once");
	assert.equal(card.querySelectorAll("[data-choice][data-dismiss]").length, 2);
});

test("reduced motion goes directly to the result; a visit during the outcome never revives the controls", async () => {
	const r = scene(true), card = r.card();
	card.querySelector(".ask-opt")!.click(); card.querySelector(".ask-send")!.click();
	await r.reply();
	r.z.hide(); r.z.show();
	assert.equal(r.card().dataset.result, "fit");
	assert.ok(r.card().hasAttribute("inert"));
	assert.equal(r.card().querySelector("[data-picked]")?.textContent, "One");
});

const css = readFileSync(new URL("../gui/zen.css", import.meta.url), "utf8");
test("the whole first quotation starts transparent; the strip can still hide it and reduced motion skips the fade", () => {
	assert.ok(/@starting-style\s*\{\s*\[data-view="zen"\] \.zen-line \{ opacity: 0;/.test(css));
	assert.ok(/\.zen-line \{[^}]*transition: opacity 1\.6s/.test(css));
	assert.ok(/prefers-reduced-motion: reduce\) \{[^\n]*\.zen-line,[^}]*transition: none/.test(css));
});

test("the resting circle rotates the line, author and original together, only after fading out", () => {
	const r = scene(), html = new El("html");
	html.dataset.calm = ""; // the page calms at 30s, before even the first line change
	Object.assign(page, { documentElement: html });
	try {
		const line = mountLine(r.later, undefined, () => 0, [{ en: "A", zh: "甲", by: "First", ja: "原" }, { en: "B", zh: "乙", by: "Second" }]);
		const before = line.el.textContent;
		r.advance(LINE_MS);
		assert.equal(line.el.dataset.fading, "");
		r.advance(FADE_MS - 1);
		assert.equal(line.el.textContent, before);
		r.advance(1);
		assert.notEqual(line.el.textContent, before);
		assert.equal(line.el.dataset.fading, undefined);
		line.stop();
	} finally { Reflect.deleteProperty(page, "documentElement"); }
});

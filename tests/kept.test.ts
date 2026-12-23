import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import type { BossWait } from "../src/contracts/snapshot.ts";
import { El, page, sessionGlobals } from "./fake-dom.ts";

// What holds a new build on Dashboard: an answer begun in any place that mounts a wait card, a question panel or a form, and nothing that was used, is over, or acts at once (zen-review-4-F002, F003, F006).
sessionGlobals();
const { begunOn, used } = await import("../gui/kept.ts");
const { waitCard } = await import("../gui/waitcard.ts");
const { mountAsk } = await import("../gui/ask.ts");
const { mountTarget } = await import("../gui/targetpicker.ts");

const PLACES = ["dock", "map", "ws-view", "session-view", "tiles", "link-alerts-pop", "auto-back"];
let at: Record<string, El>, begun: () => boolean;
const make = (tag: string, attrs: Record<string, string> = {}) => { const el = new El(tag); for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v); return el; };
beforeEach(() => {
	at = Object.fromEntries(PLACES.map((id) => [id, make(id === "auto-back" ? "dialog" : "section", { id })]));
	const stage = make("div", { id: "stage" });
	stage.append(at.map!, at["ws-view"]!, at["session-view"]!, at.tiles!);
	page.body.replaceChildren(stage, at.dock!, at["link-alerts-pop"]!, at["auto-back"]!);
	at["auto-back"]!.setAttribute("open", "");
	begun = begunOn((id: string) => page.getElementById(id) as never);
});
const typed = (el: El, text: string) => { el.value = text; el.bubble("input"); };
const wait = { id: "W1", text: "Ship it on Friday?", at: "2026-12-24T00:00:00Z", card: { type: "action", lang: "en", happened: "The build is green.", do: "Ship it." } } as BossWait;
const card = (host: El) => {
	const c = waitCard({ host: "row", wait, remote: false, actions: { press: async () => ({ ok: true, status: 200, body: { accepted: true } }), tell: async () => ({ ok: true, status: 200, body: { accepted: true } }), read: async () => ({ ok: true, status: 200, body: {} }) } as never }), el = c.el as unknown as El;
	host.append(el);
	el.querySelector(".wc-fold")!.click();
	return { c, row: (act: string) => el.find((x) => x.dataset.act === act)[0]!, box: el.querySelector(".wait-box")!, send: () => el.querySelector(".ask-send")!.click() };
};

test("a reply begun in a wait card holds the build wherever the card is drawn; cleared or sent, it does not", async () => {
	for (const place of PLACES) {
		const { row, box, send } = card(at[place]!);
		assert.equal(begun(), false, place);
		row("reply").click();
		assert.equal(begun(), true, `${place}: a picked option`);
		typed(box, "not before Friday");
		assert.equal(begun(), true, `${place}: typed words`);
		send();
		await new Promise((done) => setImmediate(done));
		assert.equal(begun(), false, `${place}: sent`);
	}
});

test("an option picked in a question panel holds the build wherever the panel is drawn", () => {
	for (const place of PLACES) {
		const root = new El("div");
		at[place]!.append(root);
		mountAsk(root as never, (async () => ({ ok: true, status: 200, body: {} })) as never, false).update({ callId: "c", tool: "ask", answer: { dialog: "d", digest: "0", select: { title: "Deploy", choices: [{ label: "Yes" }, { label: "No" }] } } } as never, true);
		assert.equal(begun(), false, place);
		root.querySelector(".ask-opt")!.click();
		assert.equal(begun(), true, place);
		root.remove();
	}
});

test("a card answered another way, a card that is over, and the return panel once closed hold nothing, whatever words are left in them", async () => {
	const a = card(at.map!);
	a.row("reply").click();
	typed(a.box, "half a reply");
	a.row("done").click();
	a.send();
	await new Promise((done) => setImmediate(done));
	assert.deepEqual([a.box.value, begun()], ["half a reply", false], "he answered with the other row");
	const b = card(at["auto-back"]!);
	b.row("reply").click();
	typed(b.box, "half a reply");
	assert.equal(begun(), true);
	at["auto-back"]!.removeAttribute("open");
	assert.equal(begun(), false, "the panel is closed for good");
	at["auto-back"]!.setAttribute("open", "");
	b.c.update({ ...wait, state: "resolved" } as BossWait, true, true);
	assert.equal(begun(), false, "the wait ended elsewhere");
});

test("the target list's filter holds nothing once a target was picked by typing, or the list closed", () => {
	const rows = [{ ws: "h", label: "Head tower" }, { ws: "o", label: "Orchard Data" }] as never, picked: string[] = [];
	const picker = mountTarget({ rows: () => rows, chosen: () => "h", pick: (t) => void picked.push(t.ws), phone: () => false }), veil = picker.veil as unknown as El, find = veil.querySelector(".target-find")!;
	at["session-view"]!.append(veil);
	for (const key of ["Enter", "Escape"]) {
		picker.show();
		typed(find, "orch");
		assert.equal(begun(), true);
		veil.bubble("keydown", { key, stopPropagation() {} });
		assert.deepEqual([picker.isOpen(), begun()], [false, false], key);
	}
	assert.deepEqual(picked, ["o"]);
});

test("what acts at once holds nothing: the settings' sliders and language, a member's trust, and the keys typed into a terminal; a form that was used is done with until he types again", () => {
	const settings = make("section", { id: "set-device" }), volume = make("input", { type: "range" }), trust = make("td", { class: "link-trust" }), level = new El("select"), sink = make("textarea", { class: "term-sink" }), form = new El("details"), name = new El("input");
	settings.append(volume);
	trust.append(level);
	form.append(name);
	at.map!.append(settings, trust, sink, form);
	typed(volume, "40");
	typed(level, "dispatch");
	typed(sink, "ls");
	assert.equal(begun(), false);
	typed(name, "my-mac");
	assert.equal(begun(), true);
	used(form as never);
	assert.equal(begun(), false);
	typed(name, "my-mac-2");
	assert.equal(begun(), true);
});

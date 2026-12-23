import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { boot } from "./bootrun.ts";
import { rulesOf } from "./css-rules.ts";
import { El, page } from "./fake-dom.ts";
import { type ModeName, mountModes } from "../gui/modeswitch.ts";

// The mode switch (gui/modeswitch.ts): one control for Dashboard and Zen, the same element in the same place in both (boss, 2026-12-24: 「就當成一般的模式切換」).
const read = (f: string) => readFileSync(new URL(`../gui/${f}`, import.meta.url), "utf8");
const markup = read("index.html"), css = read("style.css"), zen = read("zen.css");
const group = () => {
	const at = markup.indexOf('<div class="mode-switch"'), html = markup.slice(at, markup.indexOf("</div>", at) + 6);
	page.body.replaceChildren(new DOMParser().parseFromString(html, "text/html").body.firstElementChild as unknown as El);
	return page.getElementById("mode-switch")!;
};
const pressed = (g: El) => g.all((el) => el.getAttribute("aria-pressed") === "true").map((el) => el.dataset.mode);

test("the switch shows the mode that is on, a press asks for that mode, and a change from elsewhere (the palette, a session opened) shows on the next sync", () => {
	const g = group(), root = { dataset: {} as Record<string, string> }, asked: ModeName[] = [];
	let on = false;
	const modes = mountModes(g as unknown as HTMLElement, { root: root as unknown as HTMLElement, on: () => on, pick: (name) => void asked.push(name) });
	const [dashboard, zenButton] = g.all((el) => el.tagName === "button");
	assert.deepEqual([dashboard!.dataset.mode, zenButton!.dataset.mode], ["dashboard", "zen"]);
	assert.deepEqual([pressed(g), root.dataset.mode], [["dashboard"], "dashboard"]);
	zenButton!.focus();
	zenButton!.click();
	assert.deepEqual(asked, ["zen"]);
	assert.notEqual(page.activeElement, zenButton, "the press lets go of the focus, so Enter and Space are the new mode's keys, not the button's again");
	on = true;
	modes.sync();
	assert.deepEqual([pressed(g), root.dataset.mode], [["zen"], "zen"]);
	dashboard!.click();
	assert.deepEqual(asked, ["zen", "dashboard"]);
});

test("one switch, first in the page's header, each mode named in words and told to a reader; the old Zen button is gone", () => {
	const g = group();
	assert.equal(markup.split('id="mode-switch"').length, 2);
	assert.ok(markup.indexOf('id="mode-switch"') > markup.indexOf('id="hud"') && markup.indexOf('id="mode-switch"') < markup.indexOf('class="brand"'), "first in the header: its place depends on no theme's fonts");
	assert.deepEqual([g.getAttribute("role"), g.dataset.mLabel], ["group", "mode_label"]);
	for (const b of g.all((el) => el.tagName === "button")) assert.ok(b.dataset.mLabel && b.dataset.mTitle && b.querySelector("svg") && b.querySelector("span")!.dataset.m, "a glyph for a phone, a word, and a name");
	assert.ok(!/zen-enter/.test(markup + css + zen + read("themes/geek/geek.css")));
});

test("Zen keeps the header's box and shows the switch alone in it, so it stays on the same pixels; a layer over Zen hides it", () => {
	const rule = (sel: string) => rulesOf(css).filter((r) => r.parts.includes(sel)).map((r) => r.body).join(";");
	assert.match(rule('html[data-view="zen"] .shell > :not(#hud)'), /display: none/);
	assert.match(rule('html[data-view="zen"] #hud > :not(#mode-switch)'), /display: none/);
	assert.ok(!rulesOf(css).some((r) => r.parts.some((p) => /^html\[data-view="zen"\] (:is\()?\.shell[,)]?/.test(p) && !p.includes(">")) && /display: none/.test(r.body)), "the shell itself is laid out");
	assert.match(rule('html[data-view="zen"] #hud'), /pointer-events: none/, "the empty header takes no press from Zen's corner");
	assert.match(rule('html[data-view="zen"] #mode-switch'), /pointer-events: auto/);
	const hidden = rulesOf(zen).find((r) => r.parts.some((p) => p.endsWith("#mode-switch")) && /visibility: hidden/.test(r.body));
	for (const layer of [".zen-term", ".palette", ".zen-menu", ".zen-musicpanel", ".target-veil"]) assert.ok(hidden?.selector.includes(layer), `${layer} covers the page: the switch is not over it`);
});

test("the first frame lights the right mode, before any script of the page runs", () => {
	assert.deepEqual([boot("raven", false, null, { zen: "1" }).mode, boot("raven", false, null, { zen: "0" }).mode, boot("zen", false, null).mode, boot("zen", false, null, { zen: "0" }).mode, boot(null, false, null).mode], ["zen", "dashboard", "zen", "dashboard", "dashboard"]);
	for (const mode of ["dashboard", "zen"]) assert.ok(rulesOf(css).some((r) => r.parts.includes(`html[data-mode="${mode}"] .mode-switch [data-mode="${mode}"]`)), mode);
});

test("the words: the page is Dashboard, Zen is Zen, and nothing tells of Esc Esc but the terminal inside Zen", () => {
	for (const [file, dashboard, back] of [["en", "Dashboard", "Switch to Dashboard"], ["zh-TW", "儀表板", "切換到儀表板"]] as const) {
		const words = JSON.parse(read(`messages/${file}.json`)) as Record<string, string>;
		assert.deepEqual([words.mode_dashboard, words.pal_leave], [dashboard, back]);
		for (const gone of ["zen_enter", "zen_enter_wide", "zen_enter_title", "zen_leave", "zen_leave_title", "zen_esc_hint"]) assert.equal(words[gone], undefined, gone);
		assert.deepEqual(Object.entries(words).filter(([k, v]) => /^(zen|pal)_/.test(k) && /Esc Esc|Esc again|再按一次/.test(v)).map(([k]) => k), ["zen_term_esc_hint"]);
	}
});

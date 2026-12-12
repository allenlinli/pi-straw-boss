import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { El, page } from "./fake-dom.ts";

const markup = readFileSync(new URL("../gui/index.html", import.meta.url), "utf8");
const frame = () => {
	const shell = markup.slice(markup.indexOf('<div class="shell"'), markup.indexOf('<section class="zoom'));
	page.body.replaceChildren(new DOMParser().parseFromString(shell, "text/html").body.firstElementChild as unknown as El);
	return (id: string) => page.getElementById(id)!;
};

test("Home uses real Map and Head links; a phone keeps Head and Settings inside More even without any map actions", async () => {
	const el = frame(), nav = el("map-nav"), head = el("head-btn"), prefs = el("prefs"), pop = el("bar-pop");
	assert.ok(nav?.querySelector('a[href="./"]')?.getAttribute("aria-current") === "page", "missing selected Map tab");
	const { mapFrame } = await import("../gui/mapframe.ts");
	pop.matches = (selector) => { assert.equal(selector, ":popover-open"); return false; };
	const place = mapFrame((id) => el(id) as unknown as HTMLElement);
	place(true, false);
	assert.ok(nav.contains(head));
	assert.equal(head.getAttribute("href"), "head");
	assert.equal(head.dataset.route, "head");
	assert.ok(el("map-key").contains(el("legend")) && el("map-key").contains(el("s-working")));
	head.hidden = true;
	prefs.focus();
	place(true, true);
	assert.equal(page.activeElement, el("bar-more"), "a control moving inside the closed menu hands focus to More");
	assert.ok(pop.contains(head) && pop.contains(prefs));
	assert.equal(prefs.dataset.route, "settings");
	place(true, false);
	assert.equal(page.activeElement, prefs, "when More leaves the row, Settings takes focus if Head is unavailable");
	place(true, true);
	assert.ok(head.hidden, "presentation does not decide whether the head is available");
	place(false, true);
	assert.ok(!pop.contains(prefs) && pop.contains(head));
	assert.ok(!el("map-key").contains(el("legend")) && !el("map-key").contains(el("s-working")));
	assert.equal(page.body.all((node) => node.id === "prefs").length, 1);
});

test("Home heading counts the same bases and sessions as the reading, not allied devices", async () => {
	const el = frame();
	assert.equal(el("map-heading")?.getAttribute("data-m"), "map_heading");
	const { mapTotals } = await import("../gui/mapframe.ts");
	assert.equal(mapTotals(0, 0), "No bases");
	assert.equal(mapTotals(1, 1), "1 base · 1 session");
	assert.equal(mapTotals(3, 6), "3 bases · 6 sessions");
	assert.ok(el("map-counts") && !el("map-counts").hasAttribute("aria-live"));
});

test("only an empty reading gets the decorative lighthouse; one real New base control serves both states", () => {
	const el = frame();
	assert.equal(el("map-empty")?.querySelector("img")?.getAttribute("alt"), "");
	assert.equal(page.body.all((n) => n.dataset.open === "base").length, 1);
	const css = readFileSync(new URL("../gui/style.css", import.meta.url), "utf8");
	assert.ok(css.includes('#map[data-empty] #map-empty { display: grid;'));
	assert.ok(css.includes('html[data-view="standard"] #map[data-empty] .new-base'), "the dark CTA text belongs only on Standard's bright background");
	const render = readFileSync(new URL("../gui/render.ts", import.meta.url), "utf8");
	assert.ok(render.includes('toggleAttribute("data-empty", !ordered.length && !loose.length)'), "a loose ally is a real map card");
	for (const file of ["en", "zh-TW"]) {
		const words = JSON.parse(readFileSync(new URL(`../gui/messages/${file}.json`, import.meta.url), "utf8"));
		assert.equal(words.map_heading, file === "en" ? "Work map" : "工作地圖");
		assert.ok(words.map_empty && words.map_empty_hint);
	}
});

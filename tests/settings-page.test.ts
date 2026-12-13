import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { mountSettings, type Panel, type Part, type Tab } from "../gui/settings.ts";
import { El, page as dom } from "./fake-dom.ts";

// The settings page's sections (gui/settings.ts): Phone & devices, Teams, and Server are `<details>` that fill with their panel when they open and drop it when they close or the page is left.
// Who may have which is decided by main.ts (a paired device has neither Phone nor Server, a desk window no Phone) and told to mountSettings; the page's own markup is read from index.html here.

class Box {
	hidden = false;
	open = false;
	body = new El("div");
	listeners: (() => void)[] = [];
	scrolled = 0;
	focused = 0;
	id: string;
	constructor(id: string) { this.id = id; }
	querySelector(selector: string) { return selector === ".set-body" ? this.body : selector === "summary" ? { focus: () => this.focused++ } : null; }
	addEventListener(type: string, fn: () => void) { if (type === "toggle") this.listeners.push(fn); }
	scrollIntoView() { this.scrolled++; }
	/** A person's press on the summary: the open state flips and the browser says so. */
	press() { this.open = !this.open; for (const fn of this.listeners) fn(); }
}
function page(allowed = { phone: true, server: true }) {
	const boxes = new Map(["phone", "teams", "server"].map((n) => [n, new Box(`set-${n}`)]));
	const root = { querySelector: (selector: string) => boxes.get(selector.replace("#set-", "")) ?? null } as unknown as HTMLElement;
	const made: string[] = [], closed: string[] = [], selected: string[] = [], gate = new Map<string, () => void>();
	const panel = (name: string, tab: Tab): Panel => ({ id: name, title: name, body: () => new El("div") as unknown as HTMLElement, closed: () => void closed.push(name), ...(name === "phone" ? { select: (t: Tab) => void selected.push(t) } : {}), ...(made.push(`${name}:${tab}`) && {}) });
	const failures = new Map<string, () => void>();
	const make = Object.fromEntries((["phone", "teams", "server"] as Part[]).map((n) => [n, (tab: () => Tab, local: boolean) => new Promise<Panel>((done, reject) => {
		failures.set(n, () => reject(new Error("chunk offline")));
		gate.set(n, () => {
			if (n === "teams") assert.equal(local, allowed.server, "Teams uses the host page, even in a desk window");
			done(panel(n, tab()));
		});
	})])) as Parameters<typeof mountSettings>[2];
	const settings = mountSettings(root, allowed, make);
	/** Lets a panel's chunk arrive. */
	const arrive = async (name: string) => { gate.get(name)?.(); gate.delete(name); await new Promise<void>((r) => setImmediate(r)); };
	const fail = async (name: string) => { failures.get(name)!(); gate.delete(name); await settle(); };
	return { boxes, settings, made, closed, selected, arrive, gate, fail };
}

const settle = () => new Promise<void>((done) => setImmediate(done));

test("offline Teams navigation waits for live; a rejected Settings chunk retries only the current route", async () => {
	const { settingsRoute } = await import("../gui/settingsroute.ts");
	const p = page();
	let loads = 0;
	const route = settingsRoute(async () => {
		if (++loads === 1) throw new Error("Settings offline");
		return p.settings;
	}, new El("div") as unknown as HTMLElement);
	route.show("teams");
	assert.equal(loads, 0);
	route.live(true);
	await settle();
	route.live(true);
	assert.equal(loads, 1, "a ping is not another reconnect");
	route.live(false);
	route.live(true);
	await settle();
	assert.equal(loads, 2);
	assert.ok(p.gate.has("teams"));
	await p.arrive("teams");
	route.live(false);
	route.live(true);
	assert.deepEqual([p.made, p.closed, p.boxes.get("teams")!.focused], [["teams:tailscale"], [], 1]);
	route.hide();
	route.live(false);
	route.show("phone");
	route.hide();
	route.live(true);
	assert.equal(p.gate.size, 0, "leaving cancels an offline visit");
});

test("reconnect refills an open Teams section after a nested chunk failure without reopening or remounting other panels", async () => {
	const p = page();
	p.settings.show("phone");
	await p.arrive("phone");
	p.settings.show("teams");
	await p.fail("teams");
	const box = p.boxes.get("teams")!;
	assert.deepEqual([box.open, box.body.kids.length], [true, 1]);
	assert.match(box.body.textContent, /could not load Teams/i);
	p.settings.resume();
	assert.deepEqual([...p.gate.keys()], ["teams"]);
	await p.arrive("teams");
	p.settings.resume();
	assert.deepEqual([p.made, p.closed, p.selected, box.body.kids.length, box.focused], [["phone:tailscale", "teams:tailscale"], [], [], 1, 1]);
	box.press();
	p.settings.resume();
	assert.equal(p.gate.size, 0);
	assert.equal(box.open, false);
});

test("an offline Teams visit focuses the page heading on reconnect even if its chunk then fails", async () => {
	const { settingsRoute } = await import("../gui/settingsroute.ts");
	const root = new El("section"), title = new El("h2"), notice = new El("div");
	title.setAttribute("id", "settings-title");
	root.append(title, notice);
	dom.body.replaceChildren(root);
	const route = settingsRoute(async () => { throw new Error("offline"); }, notice as unknown as HTMLElement);
	route.show("teams");
	route.live(true);
	await settle();
	assert.ok(dom.activeElement === title, "after the guard closes, the page has a target before the chunk can load");
	assert.match(notice.textContent, /Try again/);
});

test("either missing chunk gives a local retry on the same Teams route without repeating successful effects", async () => {
	const { settingsRoute } = await import("../gui/settingsroute.ts");
	const p = page(), notice = new El("div"), box = p.boxes.get("teams")!;
	let loads = 0;
	const route = settingsRoute(async () => {
		if (++loads === 1) throw new Error("private asset path");
		return p.settings;
	}, notice as unknown as HTMLElement);
	route.live(true);
	route.show("teams");
	await settle();
	assert.match(notice.textContent, /could not load Settings.*Try again/i);
	assert.doesNotMatch(notice.textContent, /private/);
	const retry = notice.querySelector("button")!;
	retry.click(); retry.click();
	await settle();
	assert.equal(notice.textContent, "");
	assert.equal(loads, 2);
	await p.fail("teams");
	assert.match(box.body.textContent, /could not load Teams.*Try again/i);
	const again = box.body.querySelector("button")!;
	again.click(); again.click();
	await p.arrive("teams");
	assert.deepEqual([loads, p.made, p.closed], [2, ["teams:tailscale"], []]);
	assert.equal(box.body.textContent, "");
	route.show();
	assert.equal(box.open, false, "returning to general settings stops the dedicated Teams panel");
	assert.deepEqual(p.closed, ["teams"]);
});

test("a failure arriving after reconnect retries once at either lazy boundary, without replaying the visit", async () => {
	const { settingsRoute } = await import("../gui/settingsroute.ts");
	const p = page();
	let loads = 0, reject!: () => void;
	const route = settingsRoute(async () => ++loads === 1 ? new Promise<ReturnType<typeof mountSettings>>((_, fail) => { reject = () => fail(new Error("late failure")); }) : p.settings, new El("div") as unknown as HTMLElement);
	route.live(true);
	route.show("phone");
	route.live(false);
	route.show("teams");
	route.live(true);
	reject();
	await settle();
	assert.deepEqual([loads, ...p.gate.keys()], [2, "teams"]);
	route.live(false);
	route.live(true);
	await p.fail("teams");
	assert.deepEqual([...p.gate.keys()], ["teams"]);
	await p.arrive("teams");
	assert.deepEqual([p.made, p.boxes.get("teams")!.focused], [["teams:tailscale"], 1]);
});

test("a section this page may not have stays hidden, and a route to it opens nothing and fetches nothing", async () => {
	for (const [allowed, hidden] of [[{ phone: false, server: false }, ["phone", "server"]], [{ phone: false, server: true }, ["phone"]], [{ phone: true, server: true }, []]] as const) {
		const p = page(allowed);
		assert.deepEqual([...p.boxes].filter(([, b]) => b.hidden).map(([n]) => n), hidden);
		assert.equal(p.boxes.get("teams")!.hidden, false, "Teams is every page's: a paired device reads it");
		p.settings.show("teams");
		await p.arrive("teams");
		assert.equal(p.boxes.get("teams")!.focused, 1);
		for (const section of ["phone", "wifi", "server"] as const) {
			p.settings.show(section);
			await p.arrive(section === "wifi" ? "phone" : section);
		}
		for (const name of hidden) assert.equal(p.boxes.get(name)!.open, false, `${name} stays shut`);
		assert.ok(p.made.every((m) => !(hidden as readonly string[]).includes(m.split(":")[0]!)), `built ${p.made.join(", ")}`);
	}
});

test("a section builds when it opens (by a route or by hand), only once, and is dropped when it closes or the page is left", async () => {
	const p = page();
	p.settings.show("teams");
	p.settings.show("teams"); // the route twice while the chunk loads
	p.boxes.get("teams")!.press(); // the browser's toggle for the open the route made (the box is already open: the press shuts it)
	assert.equal(p.boxes.get("teams")!.open, false);
	await p.arrive("teams");
	assert.deepEqual([p.made.length, p.boxes.get("teams")!.body.kids.length, p.closed], [1, 0, []], "closed again while it loaded: what arrived is not drawn");
	p.boxes.get("teams")!.press(); // open by hand
	await p.arrive("teams");
	assert.deepEqual([p.made, p.boxes.get("teams")!.body.kids.length], [["teams:tailscale", "teams:tailscale"], 1]);
	p.boxes.get("teams")!.press();
	assert.deepEqual([p.closed, p.boxes.get("teams")!.body.kids.length], [["teams"], 0], "closing runs the panel's end (its poll stops) and empties the section");
	p.settings.show("server");
	await p.arrive("server");
	p.boxes.get("teams")!.press();
	await p.arrive("teams");
	p.settings.hide();
	assert.deepEqual([...p.boxes.values()].map((b) => b.open), [false, false, false]);
	assert.deepEqual(p.closed.sort(), ["server", "teams", "teams"], "leaving the page ends every open panel");
	assert.deepEqual([...p.boxes.values()].map((b) => b.body.kids.length), [0, 0, 0]);
});

test("Wi-Fi is Phone on its Same Wi-Fi tab: it opens Phone there, and moves a Phone that is already built", async () => {
	const p = page();
	p.settings.show("wifi");
	await p.arrive("phone");
	assert.deepEqual([p.made, p.boxes.get("phone")!.open, p.boxes.get("phone")!.scrolled], [["phone:lan"], true, 1]);
	p.settings.show("phone");
	p.settings.show("wifi");
	assert.deepEqual(p.selected, ["tailscale", "lan"], "an open Phone follows the route's tab without being built again");
	assert.deepEqual(p.made, ["phone:lan"]);
	const hand = page();
	hand.boxes.get("phone")!.press();
	await hand.arrive("phone");
	assert.deepEqual(hand.made, ["phone:tailscale"], "opened by hand it starts on Tailscale");
});

test("a route with no section opens none and leaves what is open as it is", async () => {
	const p = page();
	p.settings.show();
	assert.deepEqual([...p.boxes.values()].map((b) => b.open), [false, false, false]);
});

test("the page's markup: This device is always there with its words, the three disclosures are closed and fill later, the gear is a link to the route, and the old popover and tiles are gone", () => {
	const html = readFileSync(new URL("../gui/index.html", import.meta.url), "utf8");
	for (const id of ["set-device", "set-phone", "set-teams", "set-server", "settings-view", "view-pick", "remind", "effects", "effects-vol", "effects-try", "background", "background-vol", "lang"]) assert.ok(html.includes(`id="${id}"`), id);
	for (const name of ["phone", "teams", "server"]) assert.match(html, new RegExp(`<details class="set-group" id="set-${name}"(?: hidden)?><summary><h3 data-m="set_${name}">`), name);
	assert.match(html, /<a[^>]+id="teams-route"[^>]+data-route="settings\/teams"/);
	assert.match(html, /id="settings-title"[^>]+tabindex="-1"/);
	assert.doesNotMatch(html, /id="settings-title"[^>]*data-m=/, "a late theme retranslation must not overwrite Settings / Teams with the static Settings label");
	assert.match(html, /id="settings-load"/);
	assert.match(html, /class="head-back"[^>]+data-back/);
	assert.match(html, /<a class="pair-btn prefs-btn" id="prefs" href="settings" data-route="settings"/);
	assert.doesNotMatch(html, /prefs-pop|sound-pop|id="sound"|id="sound-vol"|id="pair"|id="server"|id="teams"|popovertarget="prefs-pop"/);
	for (const id of ["remind", "effects", "background"]) assert.match(html, new RegExp(`<button class="pair-btn tog" id="${id}" type="button" aria-pressed="\\w+" aria-labelledby="${id}-label"`), `${id} is a labelled switch`);
	assert.doesNotMatch(html.slice(html.indexOf('id="set-phone"')), /<details class="set-group"[^>]* open/, "no section starts open");
});

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { Net } from "../src/net.ts";
import { El, page } from "./fake-dom.ts";
import { createStream, type Source } from "../gui/stream.ts";

const active = { state: "active", teams: 1, known: 3, online: 2, pending: 2, joins: 1, notices: 3, outages: [] } as const;
const empty = { allies: [], alerts: [], confirms: [], units: [] };
const live = { state: "live" as const, attempt: 0 };
async function home() {
	const html = readFileSync(new URL("../gui/index.html", import.meta.url), "utf8");
	assert.ok(html.indexOf('id="link-home"') > html.indexOf("</header>") && html.indexOf('id="link-home"') < html.indexOf('id="map"'), "Home needs a permanent Link slot before the map");
	assert.match(html.slice(html.indexOf('<dialog class="connect"')), /id="link-wait"/, "the offline page needs the same entry inside its modal");
	const slot = new El("div"), overlay = new El("div");
	page.body.replaceChildren(slot, overlay);
	const { mountLinkHome } = await import("../gui/linkhome.ts");
	let visits = 0;
	const home = mountLinkHome(slot as unknown as HTMLElement, overlay as unknown as HTMLElement, () => { visits++; });
	return { home, slot, overlay, visits: () => visits };
}

test("Home always links to Teams on an empty map, distinguishes every reading and never treats a legacy summary as counts", async () => {
	const { home: h, slot } = await home();
	h.status(live);
	const link = slot.querySelector('a[href="settings/teams"]')!;
	assert.equal(link.getAttribute("data-route"), "settings/teams");
	link.focus();
	for (const summary of [undefined, empty]) {
		h.net({ bases: [], link: summary });
		assert.match(slot.textContent, /Unknown/);
		assert.doesNotMatch(slot.textContent, /\d|No teams|Running|Not set up/);
	}
	for (const [state, text] of [["refused", /Policy refused/], ["not_configured", /Not set up/], ["waiting", /Waiting for the primary sb server/], ["unavailable", /Unavailable/], ["unknown", /Unknown/]] as const) {
		h.net({ bases: [], linkStatus: { state } });
		assert.match(slot.textContent, text);
		assert.doesNotMatch(slot.textContent, /\d/);
	}
	const zero = { ...active, known: 0, online: 0, pending: 0, joins: 0, notices: 0, outages: [] };
	h.net({ bases: [], linkStatus: { ...zero, teams: 0 } });
	assert.match(slot.textContent, /Running.*No teams/);
	h.net({ bases: [], linkStatus: zero });
	assert.match(slot.textContent, /No listed teammates online/);
	h.net({ bases: [], linkStatus: { ...zero, online: 2, known: 3 } });
	assert.match(slot.textContent, /2 of 3 listed.*No pending/);
	assert.equal(page.activeElement, link);
	assert.equal(slot.querySelector("button"), null);
});

test("Home uses listed counts, separates host reviews and names only the team matching each outage", async () => {
	const { home: h, slot } = await home();
	h.status(live);
	const link: Net["link"] = { ...empty, alerts: [{ id: "down/b", kind: "unreachable", team: "b", teamName: "<Harbor>", level: "warning", data: { minutes: 17, reason: "private" } }] };
	h.net({ bases: [], link, linkStatus: { ...active, outages: [{ team: "a" }, { team: "b", minutes: 17 }] } });
	assert.match(slot.textContent, /2 of 3 listed.*2 decisions.*1 join request.*host.*3 notices/);
	assert.match(slot.textContent, /<Harbor>.*17 minutes/);
	assert.doesNotMatch(slot.textContent, /private|undefined|NaN|team a\b/);
	assert.equal(slot.querySelector('[role="status"]')!.textContent, "Running", "no count in the live region");
});

test("a focused Teams entry follows both modal transitions, without stealing focus from another control", async () => {
	const { home: h, slot, overlay } = await home();
	const offline = { state: "offline" as const, attempt: 9 }, other = new El("button"), retry = new El("button");
	slot.append(other);
	overlay.append(retry);
	h.status(live);
	const entry = slot.querySelector("a")!;
	entry.focus();
	h.status(offline, () => retry.focus()); // showModal moves focus before the summary moves
	assert.ok(page.activeElement === entry && overlay.contains(entry));
	h.status(live, () => other.focus()); // close restores the old page focus
	assert.ok(page.activeElement === entry && slot.contains(entry));
	other.focus();
	h.status(offline, () => retry.focus());
	assert.ok(page.activeElement === retry);
	h.status(live, () => other.focus());
	assert.ok(page.activeElement === other);
	h.status(offline);
	entry.focus();
	h.status(live);
	assert.ok(page.activeElement === entry);
});

test("the modal stops document clicks, so an offline Teams visit navigates in place without reloading the disconnected page", async () => {
	const { home: h, overlay, visits } = await home();
	h.status({ state: "offline", attempt: 9 });
	let blocked = 0;
	const click = { button: 0, preventDefault() { blocked++; } };
	const entry = overlay.querySelector("a")!;
	entry.bubble("click", { ...click, metaKey: true });
	assert.deepEqual([blocked, visits()], [0, 0]);
	entry.bubble("click", click);
	assert.deepEqual([blocked, visits()], [1, 1]);
	h.status(live);
	entry.bubble("click", click);
	assert.deepEqual([blocked, visits()], [1, 1], "the document router handles the live link once");
});

test("the live stream moves the same Home entry into the connection guard; pings do not freshen stale figures", async (t) => {
	t.mock.timers.enable({ apis: ["Date"], now: new Date(2026, 0, 1, 14, 32).getTime() });
	const { home: h, slot, overlay } = await home();
	const listeners = new Map<string, (data: string) => void>();
	let fail!: () => void;
	const open = (): Source => ({ listen: (name, fn) => void listeners.set(name, fn), onError: (error) => { fail = error; }, close() {} });
	const stream = createStream({ open, now: Date.now, random: () => 0, hidden: () => false, setTimeout: () => 1, clearTimeout() {}, onNet: h.net, onStatus: h.status });
	stream.start();
	assert.match(overlay.textContent, /Loading/);
	const send = (linkStatus: Net["linkStatus"]) => listeners.get("message")!(JSON.stringify({ bases: [], linkStatus }));
	send({ ...active, outages: [] });
	const entry = slot.querySelector("a");
	assert.ok(entry);
	t.mock.timers.tick(60_000);
	listeners.get("ping")!("");
	fail();
	assert.equal(overlay.querySelector("a"), entry);
	assert.match(overlay.textContent, /Waiting for update.*14:32.*2 of 3/);
	assert.doesNotMatch(overlay.textContent, /Running|decisions/);
	h.status({ state: "offline", attempt: 9 });
	assert.match(overlay.textContent, /offline.*14:32/i);
	stream.resume();
	listeners.get("ping")!("");
	assert.doesNotMatch(slot.textContent, /Running/);
	send({ state: "waiting" });
	assert.equal(slot.querySelector("a"), entry);
	assert.match(slot.textContent, /Starting/);
	assert.doesNotMatch(slot.textContent, /14:32|2 of 3/);
	stream.stop();
});

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import type { Net } from "../src/net.ts";
import { El, page } from "./fake-dom.ts";
import { createStream, type Source } from "../gui/stream.ts";

const active = { state: "active", teams: 1, known: 3, online: 2, pending: 2, joins: 1, notices: 3, outages: [] } as const;
const empty = { allies: [], alerts: [], confirms: [], units: [] };
const live = { state: "live" as const, attempt: 0 };
async function home(local = false) {
	const html = readFileSync(new URL("../gui/index.html", import.meta.url), "utf8");
	assert.ok(html.indexOf('id="link-home"') > html.indexOf("</header>") && html.indexOf('id="link-home"') < html.indexOf('id="map"'), "Home needs a permanent Link slot before the map");
	assert.match(html.slice(html.indexOf('<dialog class="connect"')), /id="link-wait"/, "the offline page needs the same entry inside its modal");
	const slot = new El("div"), overlay = new El("div");
	const dialog = new El("dialog"), line = new El("p"), retry = new El("button");
	line.setAttribute("id", "connect-text");
	retry.setAttribute("id", "connect-retry");
	dialog.append(overlay, line, retry);
	page.body.replaceChildren(slot, dialog);
	const { mountLinkHome } = await import("../gui/linkhome.ts");
	let visits = 0;
	const home = mountLinkHome(slot as unknown as HTMLElement, overlay as unknown as HTMLElement, () => { visits++; }, local);
	return { home, slot, overlay, line, retry, visits: () => visits };
}

test("stale Home keeps the recorded map readable below the opaque guard controls; Teams has its own page above the fold", () => {
	const css = readFileSync(new URL("../gui/style.css", import.meta.url), "utf8");
	const html = readFileSync(new URL("../gui/index.html", import.meta.url), "utf8");
	assert.match(html, /id="map-last"/);
	assert.match(html, /id="map-paused"/);
	assert.match(css, /\[data-recorded\][^{}]*\.connect\[open\] \{[^}]*background: transparent/);
	assert.match(css, /#link-wait \.link-summary \{[^}]*background: [^;]*var\(--bg\)/);
	assert.doesNotMatch(css, /data-stale[^{}]+\.map[^{}]+opacity: 0.4/);
	assert.match(css, /\[data-teams\][^{]*#set-device[^{}]*\{[^}]*display: none/);
	const zh = JSON.parse(readFileSync(new URL("../gui/messages/zh-TW.json", import.meta.url), "utf8"));
	assert.deepEqual([zh.link_home_online, zh.link_home_empty, zh.link_unknown_reason, zh.link_home_stale], ["{online} / {known} 位隊友上線", "目前沒有隊友上線", "還沒收到 Straw Link 狀態", "資料已過期"]);
	assert.match(zh.map_paused, /暫停操作/);
});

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
	assert.match(slot.textContent, /No teammates online/);
	h.net({ bases: [], linkStatus: { ...zero, known: 2 } });
	assert.match(slot.textContent, /No teammates online/);
	assert.doesNotMatch(slot.textContent, /0 of|No pending/);
	h.net({ bases: [], linkStatus: { ...zero, online: 2, known: 3 } });
	assert.match(slot.textContent, /2 of 3 online.*No pending/);
	assert.equal(page.activeElement, link);
	assert.equal(slot.querySelector("button"), null);
});

test("Home uses listed counts, separates host reviews and names only the team matching each outage", async () => {
	const { home: h, slot } = await home();
	h.status(live);
	const link: Net["link"] = { ...empty, alerts: [{ id: "down/b", kind: "unreachable", team: "b", teamName: "<Harbor>", level: "warning", data: { minutes: 17, reason: "private" } }] };
	h.net({ bases: [], link, linkStatus: { ...active, outages: [{ team: "a" }, { team: "b", minutes: 17 }] } });
	assert.match(slot.textContent, /2 of 3 online.*2 decisions.*1 join request.*host.*3 notices/);
	assert.match(slot.textContent, /<Harbor>.*17 minutes/);
	assert.doesNotMatch(slot.textContent, /private|undefined|NaN|team a\b/);
	assert.equal(slot.querySelector('[role="status"]')!.textContent, "Running", "no count in the live region");
});

test("Home setup points to this Teams page only on the host and never adds a setup action", async () => {
	for (const local of [true, false]) {
		const { home: h, slot } = await home(local);
		h.status(live);
		h.net({ bases: [], linkStatus: { state: "not_configured" } });
		assert.match(slot.textContent, local ? /Open Teams to set up/ : /Open Teams on the host computer/);
		assert.equal(slot.querySelector("button"), null);
	}
});

for (const action of ["automatic", "automatic resume", "keyboard Retry", "pointer Retry", "keyboard Teams", "later recovery"] as const) test(`first failed stream: ${action} keeps the expected focus after recovery`, async () => {
	const { home: h, slot, overlay, line, retry } = await home();
	const reconnect = { state: "reconnecting" as const, attempt: 1 };
	h.status({ state: "connecting", attempt: 0 }, () => line.focus());
	if (action === "later recovery") h.status(live, () => line.blur());
	h.status(reconnect, () => line.focus());
	const entry = overlay.querySelector("a")!;
	if (action === "keyboard Teams") entry.focus();
	if (action.endsWith("Retry") || action === "automatic resume") {
		h.status({ state: "offline", attempt: 9 });
		if (action === "keyboard Retry") retry.focus();
		if (action.endsWith("Retry")) retry.bubble("click");
		h.status({ ...reconnect, attempt: 0 }, () => line.focus());
	}
	h.net({ bases: [] }); // createStream delivers the snapshot and clears the problem before reporting live
	h.status(reconnect);
	h.status(live, () => page.activeElement?.blur());
	assert.ok(slot.contains(entry));
	assert.equal(page.activeElement, action.startsWith("automatic") ? page.body : entry);
});

test("first connection doesn't autofocus Teams; Retry restores the entry when Chrome still reports the closed dialog's text", async () => {
	const { home: h, slot, overlay, line, retry } = await home();
	const connecting = { state: "connecting" as const, attempt: 0 };
	h.status(connecting, () => line.focus());
	h.net({ bases: [] });
	h.status(live, () => line.blur());
	assert.equal(page.activeElement, page.body, "the connecting line wasn't a request to open Teams");
	const entry = slot.querySelector("a")!;
	entry.focus();
	h.status({ state: "reconnecting", attempt: 1 }, () => line.focus());
	assert.ok(overlay.contains(entry) && page.activeElement === entry);
	h.status({ state: "offline", attempt: 9 });
	retry.focus();
	h.status({ state: "reconnecting", attempt: 0 }, () => line.focus());
	h.net({ bases: [] });
	h.status(live); // Chrome drops focus to BODY a frame later if nothing takes it now.
	assert.ok(slot.contains(entry) && page.activeElement === entry);
});

test("the offline Teams route moves focus to the guard; a retry falling back to body returns to the map entry", async () => {
	const { home: h, slot, overlay, line, retry } = await home();
	h.status({ state: "offline", attempt: 9 });
	const entry = overlay.querySelector("a")!;
	entry.focus();
	entry.bubble("click", { button: 0, preventDefault() {} });
	assert.ok(page.activeElement === line);
	retry.focus();
	h.status(live, () => retry.blur());
	assert.ok(page.activeElement === entry && slot.contains(entry));
});

test("on the offline Teams route the hidden Home entry cannot take focus, so the heading does", async () => {
	const { home: h, slot, overlay, line, retry } = await home();
	const title = new El("h2");
	title.id = "settings-title";
	page.body.append(title);
	h.status({ state: "offline", attempt: 9 });
	const entry = overlay.querySelector("a")!;
	entry.focus = () => {}; // the real Home region is display:none outside the map
	retry.focus();
	h.status({ state: "reconnecting", attempt: 0 }, () => line.focus());
	h.status(live);
	assert.ok(slot.contains(entry) && page.activeElement === title);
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
	h.status(live, () => other.focus()); // closing moved focus to another valid control
	assert.ok(page.activeElement === other && slot.contains(entry), "a valid restoration wins even when Teams was focused in the overlay");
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
	assert.match(overlay.textContent, /Out of date.*14:32/i);
	assert.equal(h.lastReport(), "Last report 14:32", "all retained map and header counts use the snapshot timestamp, not a ping");
	stream.resume();
	listeners.get("ping")!("");
	assert.doesNotMatch(slot.textContent, /Running/);
	send({ state: "waiting" });
	assert.equal(slot.querySelector("a"), entry);
	assert.match(slot.textContent, /Starting/);
	assert.doesNotMatch(slot.textContent, /14:32|2 of 3/);
	stream.stop();
});

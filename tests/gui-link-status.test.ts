import assert from "node:assert/strict";
import { existsSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createControl } from "../src/control.ts";
import { elsewhereLink, homeLink, inProcessLink, type GuiLink } from "../src/link/guiport.ts";
import { LinkHolder } from "../src/link/holder.ts";
import type { LinkAlert, LinkSummary } from "../src/link/holdertypes.ts";
import type { PolicyDeps } from "../src/link/policy.ts";
import { LinkStore } from "../src/link/store.ts";
import type { Net } from "../src/net.ts";
import { sliceNet } from "../src/operateslice.ts";
import { World } from "./fakes.ts";
import { noLink, startHosted, stopHosted } from "./gui-world.ts";
import { linkServer } from "./link/service-world.ts";
import { alice, rosterOf, writeDevice, writeTeam } from "./link/holder-world.ts";

let world: World;
beforeEach(() => { world = new World(); });
afterEach(async () => { await stopHosted(); await world.stopAll(); });
const empty = { allies: [], alerts: [], confirms: [], units: [] };
const active = { state: "active", teams: 0, known: 0, online: 0, pending: 0, joins: 0, notices: 0, outages: [] };
const policy = (read: () => string): PolicyDeps => ({ path: "/private/infra.json", uid: 501, stat: () => ({ uid: 0, symlink: false }), writable: () => false, read });
const store = () => new LinkStore(join(world.stateDir, "link"));
const enable = (s = store()) => s.withLock(() => s.enable());
const page = (link: GuiLink) => {
	const control = createControl({ lookup: () => undefined, canonical: () => undefined, csrf: "test", link });
	return async (remote = false, key = "state") => {
		const result = await control.run(["link", key], {}, { remote, secure: true });
		return { status: result.status, body: result.body as Record<string, unknown> };
	};
};
/** First net on the real browser stream, not a request to the holder or to the CLI. */
async function home(link: GuiLink | undefined, hostPolicy?: PolicyDeps): Promise<Net> {
	const host = await startHosted(world, { gui: { link }, options: { link: { policy: hostPolicy } } });
	return new Promise((resolve, reject) => {
		const req = get(`${host.url}events`, (res) => {
			let text = "";
			res.setEncoding("utf8").on("data", (s: string) => {
				text += s;
				if (text.includes("event: problem")) { req.destroy(); reject(new Error(`net failed: ${text}`)); return; }
				const block = text.split("\n\n").slice(0, -1).find((x) => x.startsWith("data: "));
				if (block) { req.destroy(); resolve(JSON.parse(block.slice(6))); }
			});
		});
		req.on("error", reject);
	});
}

test("Home and Teams distinguish a primary with nothing configured without starting a holder or manufacturing activity", async () => {
	const host = await startHosted(world, { gui: { link: undefined } });
	const state = await host.post("link/state");
	assert.deepEqual([state.status, state.body.error, state.body.linkStatus], [409, "no_holder", { state: "not_configured" }]);
	assert.match(String(state.body.reason), /not set up/);
	await host.stop();
	const net = await home(undefined);
	assert.deepEqual(net.linkStatus, { state: "not_configured" });
	assert.equal(net.link, undefined);
	assert.equal(existsSync(join(world.stateDir, "link")), false);
});

test("an enabled primary waiting for the holder is not a setup prompt; a secondary has no Link", async () => {
	const server = linkServer(world, { start: false });
	await enable(server.service.store);
	const ask = page(inProcessLink(noLink, () => server.service, () => server.id));
	assert.deepEqual((await ask()).body.linkStatus, { state: "waiting" });
	assert.equal(server.service.holder, undefined);
	const secondary = await page(elsewhereLink())();
	assert.deepEqual([secondary.status, secondary.body.error, secondary.body.linkStatus], [409, "no_link", { state: "unavailable" }]);
	assert.deepEqual((await home(elsewhereLink())).linkStatus, { state: "unavailable" });
});

for (const fail of [false, true]) test(`Home and Teams wait for the first roster read, then ${fail ? "clear a failed start and recover" : "report active"}`, async (t) => {
	let unattended = true;
	const server = linkServer(world, { start: false, deps: { policy: policy(() => JSON.stringify({ unattended })) } });
	const link = inProcessLink(noLink, () => server.service, () => server.id);
	const states = async () => [(await homeLink(link)).linkStatus, (await page(link)()).body.linkStatus];
	// Hold the real start() after it sets running, so a failure also takes its real stop path.
	const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>(), refresh = LinkHolder.prototype.refresh;
	t.mock.method(LinkHolder.prototype, "refresh", async function (this: LinkHolder) {
		entered.resolve();
		await release.promise;
		if (fail) throw new Error("first roster failed");
		await refresh.call(this);
	}, { times: 1 });
	const look = server.service.look();
	try {
		await Promise.race([entered.promise, look.then(() => assert.fail("start skipped the first roster read"))]);
		assert.equal(server.service.holder?.active, true);
		assert.deepEqual(await states(), [{ state: "waiting" }, { state: "waiting" }]);
	} finally {
		release.resolve();
		if (fail) await assert.rejects(look, /first roster failed/);
		else await look;
	}
	if (fail) {
		assert.equal(server.service.holder?.active, false);
		assert.equal(server.service.store.readHolder(), undefined);
		unattended = false;
		assert.deepEqual(await states(), [{ state: "not_configured" }, { state: "not_configured" }]);
		unattended = true;
		await server.service.look();
	}
	assert.deepEqual(await states(), [active, { ...active, policy: "unattended" }]);
});

test("an explicit policy refusal reaches shared Home as a category only; enable remains a separate local route", async () => {
	const invalid = policy(() => "{");
	const server = linkServer(world, { deps: { policy: invalid } });
	await server.ready;
	const ask = page(inProcessLink({ ...noLink, enable: () => enable(server.service.store) }, () => server.service, () => server.id));
	for (const remote of [true, false]) assert.deepEqual((await ask(remote)).body.linkStatus, { state: "refused" });
	assert.equal((await ask(true, "enable")).status, 403);
	assert.equal((await ask(false, "enable")).status, 200);
	assert.ok(server.service.store.enabled);
	await server.stop();
	const net = await home(undefined, invalid);
	assert.deepEqual(net.linkStatus, { state: "refused" });
	assert.doesNotMatch(JSON.stringify(net), /infra.json|not valid JSON/);
});

for (const mode of ["attended", "unattended"] as const) test(`active with zero teams: effective ${mode} policy is local only; operation slices never get it`, async () => {
	await enable();
	const net = await home(undefined, policy(() => JSON.stringify({ unattended: mode === "unattended" })));
	assert.deepEqual(net.linkStatus, active);
	assert.equal(net.link, undefined, "the old activity-dependent field stays absent");
	for (const box of [true, false]) assert.equal("linkStatus" in sliceNet(net, { box, has: () => true }), false);
});

test("the real host policy wins over roster flags, including changes before the next election; paired state never gets policy or prefill text", async () => {
	let unattended = true;
	const server = linkServer(world, { deps: { tickMs: 60_000, policy: policy(() => JSON.stringify({ unattended })) } });
	await server.ready;
	const holder = server.service.holder!;
	holder.admin.setPrefill({ kind: "join", text: "invite-private", session: "private", reason: "private" });
	const ask = page(inProcessLink(noLink, () => server.service, () => server.id));
	for (unattended of [true, false]) {
		const local = await ask(), paired = await ask(true);
		assert.deepEqual(local.body.linkStatus, { ...active, policy: unattended ? "unattended" : "attended" });
		assert.deepEqual(paired.body.linkStatus, active);
		assert.match(JSON.stringify(local.body.view), /invite-private/);
		assert.doesNotMatch(JSON.stringify(paired.body), /invite-private/);
		assert.deepEqual([local.status, paired.status, (await ask(true, "decide")).status], [200, 200, 403]);
		if (unattended) assert.equal((await ask(false, "prefill-clear")).status, 409);
	}
	for (const name of ["summary", "state"]) {
		const old = await server.ask({ op: "gui", name }, server.id);
		assert.deepEqual(Object.keys(old).sort(), ["ok", name === "state" ? "view" : "summary"]);
		assert.doesNotMatch(JSON.stringify(old), /linkStatus|\"policy\"/);
		assert.equal((await server.ask({ op: "gui", name }, "outsider")).ok, false);
	}
});

for (const summary of [undefined, empty]) test(`an older ${summary ? "empty" : "missing"} summary cannot prove setup, activity or policy`, async () => {
	let reads = 0;
	const net = await home({ ...noLink, summary: async () => { reads++; return summary; }, call: async () => assert.fail("Home requested Teams") });
	assert.equal(reads, 1);
	assert.deepEqual(net.linkStatus, { state: "unknown" });
	assert.equal(net.link, undefined);
});

test("a channel snapshot with extra fields is still a legacy reading; only this server supplies status and host policy", async () => {
	const old = { ...empty, linkStatus: { ...active, state: "active" as const, policy: "attended" as const } };
	const channel = { ...noLink, summary: async () => old, call: async () => ({ ok: true, view: empty, linkStatus: old.linkStatus, hostPolicy: "attended" as const }) };
	const link = inProcessLink(channel, () => undefined, () => "host");
	assert.deepEqual((await home(link)).linkStatus, { state: "unknown" });
	for (const remote of [false, true]) assert.deepEqual((await page(link)(remote)).body, { view: empty, linkStatus: { state: "unknown" } });
});

test("a stopped team without any listed peers still counts on an empty map", async () => {
	const s = store();
	writeDevice(s, alice, "private");
	writeTeam(s, rosterOf([]), alice);
	const net = await home(undefined);
	assert.deepEqual(net.linkStatus, { ...active, teams: 1 });
	assert.equal(net.link, undefined);
});

test("an unreadable setup record cannot establish not configured", async () => {
	writeFileSync(join(world.stateDir, "config.json"), "{");
	const server = linkServer(world, { start: false });
	const ask = page(inProcessLink(noLink, () => server.service, () => server.id));
	assert.deepEqual((await ask()).body.linkStatus, { state: "unknown" });
});

test("an unavailable reader does not replace the whole net with a private error", async () => {
	const net = await home({ ...noLink, summary: async () => { throw new Error("private"); } });
	assert.deepEqual(net.linkStatus, { state: "unknown" });
	assert.doesNotMatch(JSON.stringify(net), /private/);
});

test("distinct devices and decisions; closed and answered dialogs are notices; team outages keep only reported minutes", async (t) => {
	await enable();
	const server = linkServer(world);
	await server.ready;
	const holder = server.service.holder!, view = holder.view();
	const ally = (team: string, device: string, online: boolean) => ({ team, device, online, id: `${team}/${device}`, short: "a", label: "private", workspace: null, tower: "unknown", teamName: "private", tabs: [] });
	const alert = (kind: LinkAlert["kind"], id: string, team = "a", data: LinkAlert["data"] = {}): LinkAlert => ({ id, kind, team, data, teamName: "private", level: "warning" });
	const confirm = { dialogId: "one", args: "private", team: "a", from: "d", fromLabel: "private", fromShort: "d", digest: "private", tool: "private", tower: "private", at: 0 };
	const summary: LinkSummary = {
		allies: [ally("a", "one", false), ally("b", "one", true), { ...ally("b", "one", true), workspace: "w" }, ally("a", "two", false)],
		confirms: [confirm, confirm], units: [],
		alerts: [alert("confirm", "confirm/one"), alert("join-request", "join/j"), alert("join-request", "join/j"),
			alert("dialog", "dialog/d/q"), alert("dialog", "dialog/d/q", "b"), alert("dialog", "dialog/e/q"),
			alert("dialog", "dialog/e/sent", "a", { answered: 1 }), alert("dialog", "dialog/d/closed", "a", { closed: "local" }),
			alert("unreachable", "down/b", "b", { minutes: 17 }), alert("unreachable", "down/a", "a", { minutes: "private" })],
	};
	t.mock.method(holder, "view", () => ({ ...view, ...summary, teams: [{ team: "a", relayDown: true }, { team: "b", relayDown: true }, { team: "c", relayDown: true }] }));
	const status = (await page(inProcessLink(noLink, () => server.service, () => server.id))()).body.linkStatus;
	assert.deepEqual(status, { state: "active", policy: "attended", teams: 3, known: 2, online: 1, pending: 3, joins: 1, notices: 4, outages: [{ team: "b", minutes: 17 }, { team: "a" }, { team: "c" }] });
});

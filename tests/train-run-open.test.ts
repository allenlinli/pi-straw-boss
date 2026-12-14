import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { callControl } from "../src/server/socket.ts";
import type { Towers } from "../src/server/towertypes.ts";
import { bundle, noLink, noTailscale } from "./gui-fakes.ts";
import { type Running, until } from "./server-world.ts";
import { TowerWorld } from "./tower-world.ts";
import { SHA_A, SHA_B, SHA_C } from "./train-fixtures.ts";
import { addRoute } from "../src/server/allyroute.ts";
import { readRun } from "../src/server/towerrunstore.ts";

// boss_open_main with role "train" in a tower run of the sb server (docs/specs/2026-11-07-train-workers.md §3.3, task 3): a local run's role reaches the opener, an ally run opens no train.

let world: TowerWorld;
let towers: Towers | undefined;
beforeEach(() => {
	world = new TowerWorld();
	world.setFlag(true);
	towers = undefined;
});
afterEach(() => world.close());

type Reply = Record<string, unknown> & { ok: boolean; error?: string };
const ask = (r: Running, cmd: Record<string, unknown>) => callControl(r.handle.endpoint, world.record()!.secret, cmd as { cmd: string }).then((x) => x.reply as Reply);
const started = async () => {
	const s = await world.start({
		gui: { bundle, tailscale: noTailscale, link: noLink, bindWaitMs: 200, restart: () => ({ status: 202, body: { restarting: true } }) },
		towers: { ...world.options().options.towers, expose: (t: Towers) => (towers = t) },
	});
	await s.handle.ready;
	await ask(s, { cmd: "ensure-tower", workspace: "wA" });
	return s;
};
const localToken = async (s: Running) => {
	world.client("sb-tower-wa")!.incoming({ id: "main-1", name: "docs-main" }, { id: "m0", content: { text: "go" } });
	await until(() => world.pis.size === 1, "the run");
	const [id, pi] = [...world.pis.entries()][0]!;
	let got: Reply | undefined;
	await until(async () => ((got = await ask(s, { cmd: "claim", runId: id, pane: pi.pane, pid: pi.pid, started: `T-${pi.pid}` })), got.ok && !got.wait), "the claim");
	return String(got!.token);
};
const tool = (s: Running, token: unknown, name: string, args: Record<string, unknown> = {}) => ask(s, { cmd: "run-tool", token, tool: name, args });

test("a local run's role reaches the opener: a role other than train is refused by it, a train without a manifest is refused with what is missing", async () => {
	const s = await started();
	const token = await localToken(s);
	world.sessions = [{ id: "main-1", name: "docs-main" }];
	const bad = await tool(s, token, "boss_open_main", { request: "x", sender: "docs-main", role: "main" });
	assert.equal(bad.ok, false);
	assert.match(String(bad.error), /role must be "train"/);
	const none = await tool(s, token, "boss_open_main", { request: "merge the cars", sender: "docs-main", role: "train" });
	assert.equal(none.ok, false);
	assert.match(String(none.error), /missing project and code/);
});

test("an ally run opens no train, before the gate asks the boss anything", async () => {
	const s = await started();
	const token = towers!.runs.mint("wA", { kind: "ally", device: "d1", level: "dispatch", team: "team-1" });
	for (const extra of [{}, { toolCallId: "tc-1" }]) {
		const got = await ask(s, { cmd: "run-tool", token, tool: "boss_open_main", args: { request: "project: a\ncode: 2026-11-06-m", sender: "x", role: "train" }, ...extra });
		assert.equal(got.ok, false);
		assert.match(String(got.error), /An ally run opens no train/);
	}
});

// Live 2026-11-30, train 1130q: the integrator's call_tower carried the manifest with each car's slip (`head: <40 hex>` on a line of its own, appended by sb), and the tower's model restated the cars as
// `1. MP-6031 branch agent/mp-6031 head 34d6f3b1…` in the request it passed. The server read no head from that text, so the train it opened could set none of its four cars' fates. The manifest a train
// opens on is the one the project's integrator sent, which the server finds among the messages the run took by the integrator's session id: the run's words decide neither the cars nor whose train it is.
const INTEG = { id: "integ-1", name: "integ acme" };
const TRAIN_CODE = "2026-11-30-q";
const carSlip = (ticket: string, head: string) => ["car: web", `tickets: ${ticket}`, `branch: fix/${ticket.toLowerCase()}`, `head: ${head}`, `tested-on: ${head}`, "migrations: none", "lane: normal", "deploy: none", "departs: next", "accept: none", `auth: "ship it"`, "coordinator: main-1"].join("\n");
const header = (code = TRAIN_CODE) => ["train:", "project: acme", `code: ${code}`, "app: web", "base: develop", "stages: merge", "integrator: integ-1", "", "Brief:", "- Base origin/develop 368a31e682; the chain merges clean."].join("\n");
const sentManifest = (code = TRAIN_CODE) => `${header(code)}\n\n${carSlip("T-15", SHA_A)}\n\n${carSlip("T-16", SHA_B)}`;
const restated = (code = TRAIN_CODE, heads = [SHA_A, SHA_B]) => `${header(code).replace(/^train:\n/, "")}\n\ncars (web, all lane normal):\n${heads.map((h, i) => `${i + 1}. T-${15 + i} branch fix/t-${15 + i} head ${h} accept none`).join("\n")}`;
const callTowerText = (from: { id: string; name: string }, text: string) => `[straw net from="${from.name}" id=${from.id} role=main workspace=Alpha kind=call_tower scope=tower to=x reply=expected why=shared] ${text}`;
const locOf = (paneId: string, tab = "wA:t1") => ({ status: "ok", workspace: { id: "wA", label: "Alpha" }, tab: { id: tab, label: "x" }, paneId }) as never;
type Noted = { heads: string[]; base?: string; code: string; integrator: string };
const DEV = "d".repeat(26);

let dir = "";
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); dir = ""; });
async function trainServer(noted: Noted[]) {
	// The run's own open (`boss_open_main` with `role: "train"`): with the direct path on, the server opens the train itself (tests/tower-direct-train.test.ts holds the direct-on twins).
	world.setDirect({ train: false });
	dir = realpathSync(mkdtempSync(join(tmpdir(), "psb-train-run-")));
	mkdirSync(join(dir, ".straw-boss"));
	mkdirSync(join(dir, ".git"));
	mkdirSync(join(dir, "apps/web"), { recursive: true });
	writeFileSync(join(dir, ".straw-boss", "apps.json"), JSON.stringify({ integration: { project: "acme" }, apps: [{ name: "web", dir: "apps/web", integration: { base: "develop", stages: ["merge"] } }] }));
	world.herdr.workspace("wA").worktree = { checkout_path: dir };
	const cars = { noteForward() {}, noteTrain: (t: Noted) => void noted.push(t), remoteOf: async () => undefined, appRemotesOf: async () => ({}), appNamesOf: async () => [] };
	const s = await world.start({ towers: { ...world.options().options.towers, cars: cars as never } });
	await s.handle.ready;
	await ask(s, { cmd: "ensure-tower", workspace: "wA" });
	const orig = world.herdr.onAgentStart!;
	let n = 0;
	world.herdr.onAgentStart = (p, args) => {
		orig(p, args);
		if (args.includes("--sb-run")) return;
		p.tokens.sb_role = "train";
		world.sessions.push({ id: `train-${++n}`, name: args[args.indexOf("--name") + 1]!, herdrLocation: locOf(p.pane_id, p.tab_id) });
	};
	return s;
}
/** A main of kind integrator in its own tab of the tower's workspace, working in the checkout: `integ acme` by its name. */
function integrator(id = INTEG.id, name = INTEG.name, pane = "wA:p1") {
	world.herdr.addTab(`wA:t${pane.slice(4)}`, name, pane);
	Object.assign(world.herdr.pane(pane).tokens, { sb_role: "main", sb_duty: "integrator" });
	Object.assign(world.herdr.pane(pane), { cwd: dir });
	world.sessions.push({ id, name, herdrLocation: locOf(pane, `wA:t${pane.slice(4)}`) });
	return { id, name };
}
/** A plain main of the workspace. */
function plainMain(id: string, name: string, pane: string) {
	world.herdr.addTab(`wA:t${pane.slice(4)}`, name, pane);
	Object.assign(world.herdr.pane(pane).tokens, { sb_role: "main" });
	world.sessions.push({ id, name, herdrLocation: locOf(pane, `wA:t${pane.slice(4)}`) });
	return { id, name };
}
const sendTower = (from: { id: string; name: string }, text: string, id = "m1") => world.client("sb-tower-wa")!.incoming(from, { id, content: { text: callTowerText(from, text) } } as never);
const trainTabs = () => world.herdr.commands("tab", "create").filter((a) => a.includes("STRAW_BOSS_ROLE=train"));
/** The nth run (the first by default), claimed, with every event waiting for it taken. */
async function takenRun(s: Running, n = 1) {
	const runs = () => [...world.pis.entries()].filter(([k]) => /^[0-9a-f]{16}$/.test(k));
	await until(() => runs().length >= n, `run ${n}`);
	const [id, pi] = runs()[n - 1]!;
	let got: Reply | undefined;
	await until(async () => ((got = await ask(s, { cmd: "claim", runId: id, pane: pi.pane, pid: pi.pid, started: `T-${pi.pid}` })), got.ok && !got.wait), "the claim");
	const token = String(got!.token);
	for (;;) {
		const event = (await ask(s, { cmd: "run-poll", token, idle: true })).event as { id: string } | undefined;
		if (!event) break;
		assert.equal((await ask(s, { cmd: "run-taken", token, id: event.id })).ok, true);
	}
	return token;
}

test("1130q: a train opens on the manifest the integrator sent, so the server learns every car's head from its slips, whatever the run restated in its request; the open is recorded for the integrator's session id", async () => {
	const noted: Noted[] = [];
	const s = await trainServer(noted);
	integrator();
	// A session whose name reads as the integrator's id does not make the sender ambiguous: a train's sender is a session id.
	plainMain("decoy", INTEG.id, "wA:p5");
	sendTower(INTEG, sentManifest());
	const token = await takenRun(s);
	const opened = await tool(s, token, "boss_open_main", { role: "train", request: restated(), sender: INTEG.id, label: "train 1130q" });
	assert.equal(opened.ok, true, JSON.stringify(opened));
	assert.equal((opened.details as { sender: string }).sender, INTEG.id);
	assert.deepEqual(noted.map((n) => [n.code, n.base, n.heads, n.integrator]), [[TRAIN_CODE, "develop", [SHA_A, SHA_B], INTEG.id]], "the server holds both cars of the manifest, for the integrator's session");
	const handoff = world.client("sb-tower-wa")!.sent.find((m) => m.to === "train-1")?.text ?? "";
	assert.ok(trainTabs()[0]!.includes(join(dir, "apps/web")));
	assert.ok(handoff.endsWith(`Request, verbatim:\n${sentManifest()}`), `the train gets the manifest as the integrator sent it:\n${handoff.slice(-400)}`);
});

test("F001: a train's sender is the project's integrator by session id: a name, a main that is not the integrator, and a session named as the integrator open no train", async () => {
	const noted: Noted[] = [];
	const s = await trainServer(noted);
	integrator();
	const spoof = plainMain("spoof-1", INTEG.name, "wA:p5"), other = plainMain("main-1", "docs-main", "wA:p6");
	sendTower(spoof, sentManifest().replaceAll(SHA_A, SHA_C), "m1");
	sendTower(other, sentManifest(), "m2");
	const token = await takenRun(s);
	const byName = await tool(s, token, "boss_open_main", { role: "train", request: restated(), sender: INTEG.name });
	assert.equal(byName.ok, false);
	assert.match(String(byName.error), /sender has to be the session id of the integrator of project acme \(integ-1\)/);
	const notInteg = await tool(s, token, "boss_open_main", { role: "train", request: restated(), sender: other.id });
	assert.equal(notInteg.ok, false);
	assert.match(String(notInteg.error), /main-1 is not the integrator of project acme \(integ-1\)/);
	const spoofed = await tool(s, token, "boss_open_main", { role: "train", request: restated(), sender: spoof.id });
	assert.equal(spoofed.ok, false);
	assert.match(String(spoofed.error), /spoof-1 is not the integrator of project acme/);
	assert.deepEqual([noted, trainTabs()], [[], []], "nothing opened");
});

test("F001: an integrator opened for a teammate's device opens no train, by its pane token and by the route table", async () => {
	const noted: Noted[] = [];
	const s = await trainServer(noted);
	const peer = integrator();
	sendTower(peer, sentManifest());
	const token = await takenRun(s);
	// The route table says the main was opened for a device, though its pane token says nothing of it (a process of the same user can clear a token).
	addRoute(world.slot, "wA", { device: DEV, label: "Ann's laptop", short: DEV.slice(0, 6), team: "team-1", teamName: "Team One", to: peer.id, name: peer.name, kind: "opened", at: Date.now(), pane: "wA:p1", level: "dispatch" }, Date.now());
	const byRoute = await tool(s, token, "boss_open_main", { role: "train", request: restated(), sender: peer.id });
	assert.equal(byRoute.ok, false);
	assert.match(String(byRoute.error), /integ acme \(session integ-1\) was opened for a teammate's device, so no train opens for it/);
	// Its pane token says so: a peer's main is no project's integrator by a name and a kind.
	world.herdr.pane("wA:p1").tokens.sb_opened_by = `link:${DEV}`;
	const byToken = await tool(s, token, "boss_open_main", { role: "train", request: restated(), sender: peer.id });
	assert.equal(byToken.ok, false);
	assert.match(String(byToken.error), /No integrator of project acme runs on this computer/);
	assert.deepEqual([noted, trainTabs()], [[], []], "nothing opened");
});

test("F002: with no manifest of that code from the integrator among the run's messages, no train opens, whatever heads the run's request names", async () => {
	const noted: Noted[] = [];
	const s = await trainServer(noted);
	integrator();
	sendTower(INTEG, sentManifest("2026-11-30-r"));
	const token = await takenRun(s);
	const refused = await tool(s, token, "boss_open_main", { role: "train", request: restated(), sender: INTEG.id });
	assert.equal(refused.ok, false);
	assert.match(String(refused.error), /No call_tower \(why=shared\) this run took from integ acme \(session integ-1\) carries the manifest of train 2026-11-30-q of project acme.*Ask integ acme to send the tower its train: manifest again with call_tower \(why=shared\)/s);
	assert.deepEqual([noted, trainTabs()], [[], []], "nothing opened");
});

test("F002: a reopen goes on the manifest the server kept from the first open: the run's text, in the same run or the next, opens nothing new and adds no car", async () => {
	const noted: Noted[] = [];
	const s = await trainServer(noted);
	integrator();
	sendTower(INTEG, sentManifest());
	const first = await takenRun(s);
	assert.equal((await tool(s, first, "boss_open_main", { role: "train", request: restated(), sender: INTEG.id })).ok, true);
	const again = await tool(s, first, "boss_open_main", { role: "train", request: restated(TRAIN_CODE, [SHA_C]), sender: INTEG.id });
	assert.equal(again.ok, true, JSON.stringify(again));
	assert.equal((again.details as { repeated?: true }).repeated, true);
	// The next run took no manifest at all: what the run passes still opens nothing new.
	assert.equal((await ask(s, { cmd: "run-done", token: first, note: "train 1130q opened" })).ok, true);
	const [id, pi] = [...world.pis.entries()].find(([k]) => /^[0-9a-f]{16}$/.test(k))!;
	world.live.delete(pi.pid);
	await until(() => readRun(world.slot, "wA", id)?.outcome, "the first run to end");
	const other = plainMain("main-1", "docs-main", "wA:p6");
	world.client("sb-tower-wa")!.incoming(other, { id: "m2", content: { text: "go" } });
	const next = await takenRun(s, 2);
	const later = await tool(s, next, "boss_open_main", { role: "train", request: restated(TRAIN_CODE, [SHA_C]), sender: INTEG.id });
	assert.equal(later.ok, true, JSON.stringify(later));
	assert.equal((later.details as { repeated?: true }).repeated, true);
	assert.equal(trainTabs().length, 1, "one train");
	assert.ok(noted.every((n) => n.heads.join() === [SHA_A, SHA_B].join()), JSON.stringify(noted.map((n) => n.heads)));
	assert.equal(world.client("sb-tower-wa")!.sent.filter((m) => m.to === "train-1").length, 1, "the train was handed its manifest once");
});

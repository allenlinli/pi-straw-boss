import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { bodyOf, fieldsOf } from "../src/header.ts";
import { callControl } from "../src/server/socket.ts";
import { readRun, writeRun } from "../src/server/towerrunstore.ts";
import { type Running, until } from "./server-world.ts";
import { TowerWorld } from "./tower-world.ts";
import { SHA_B, slip } from "./train-fixtures.ts";

// The forward loss of 2026-11-29 (MP-5913, MP-5914, MP-5916): a tower run took a coordinator's car slip, its forward failed (tower_reply to the 8-character id its brief shows, or to an integrator the door did not name),
// and the tower_done it called in the same turn ended the run with a note that said "forwarded". Nothing reached the integrator, and only the coordinator's 15-minute nudge said so. The server now holds tower_done while a
// car slip the run took has neither been forwarded by the code nor answered to its sender, and a local run's tower_reply finds a session by the id prefix its brief shows.

let world: TowerWorld;
let dir = "";
beforeEach(() => {
	world = new TowerWorld();
	world.setFlag(true);
	world.setDirect(false); // the tower run's own handling of a slip, which a direct slip falls back to (towerdirect.ts)
	dir = realpathSync(mkdtempSync(join(tmpdir(), "psb-slip-guard-")));
	mkdirSync(join(dir, ".straw-boss"));
	mkdirSync(join(dir, ".git"));
	world.ally.projects.set("team-1", dir);
	writeFileSync(join(dir, ".straw-boss", "apps.json"), JSON.stringify({ integration: { project: "acme" }, apps: [{ name: "web", dir: "apps/web", integration: { base: "develop" } }] }));
	world.herdr.workspace("wA").worktree = { checkout_path: dir };
});
afterEach(async () => {
	await world.close();
	rmSync(dir, { recursive: true, force: true });
});

type Reply = Record<string, unknown> & { ok: boolean; error?: string };
const ask = (r: Running, cmd: Record<string, unknown>) => callControl(r.handle.endpoint, world.record()!.secret, cmd as { cmd: string }).then((x) => x.reply as Reply);
const DEV1 = "a".repeat(26);
const towerClient = () => world.client("sb-tower-wa")!;
const loc = (paneId: string) => ({ status: "ok", workspace: { id: "wA", label: "Alpha" }, tab: { id: "wA:t1", label: "work" }, paneId });
const callTower = (from: { id: string; name: string }, text: string, why = "shared") => `[straw net from=${from.name} id=${from.id} role=main workspace=Alpha kind=call_tower scope=tower to=x reply=none why=${why}] ${text}`;
const COORD = { id: "01a21221-b15a-75be-8619-f7ab0167be41", name: "docs-main" };
const slipA = slip({ coordinator: COORD.id, accept: "none" });
const DOOR = { role: "integrator", project: "acme" };
const serverLog = () => { try { return readFileSync(join(world.stateDir, "server.log"), "utf8"); } catch { return ""; } };

/** A server whose tower opens tabs the way Herdr and pi would: the pi of a new tab joins under the name `--name` gave it, as a main, and as an integrator when that name is an integrator's. */
async function started(over: { startedAt?: number } = {}) {
	const s = await world.start({ towers: { ...world.options().options.towers, ...over, cars: { noteForward() {}, noteTrain() {}, remoteOf: async () => undefined, appRemotesOf: async () => ({}), appNamesOf: async () => [] } as never } });
	await s.handle.ready;
	await ask(s, { cmd: "ensure-tower", workspace: "wA" });
	const orig = world.herdr.onAgentStart!;
	let n = 0;
	world.herdr.onAgentStart = (p, args) => {
		orig(p, args);
		if (args.includes("--sb-run")) return;
		const name = args[args.indexOf("--name") + 1]!;
		p.tokens.sb_role = "main";
		if (/^integ \S+$/.test(name)) p.tokens.sb_duty = "integrator";
		world.sessions.push({ id: `opened-${++n}`, name, herdrLocation: loc(p.pane_id) as never });
	};
	return s;
}
const runIds = () => [...world.pis.keys()].filter((k) => /^[0-9a-f]{16}$/.test(k));
/** The nth run of this world, claimed, with every event waiting for it taken. */
async function claimed(s: Running, n: number) {
	await until(() => runIds().length >= n, `run ${n} to start`);
	const id = runIds()[n - 1]!, pi = world.pis.get(id)!;
	let got: Reply | undefined;
	await until(async () => ((got = await ask(s, { cmd: "claim", runId: id, pane: pi.pane, pid: pi.pid, started: `T-${pi.pid}` })), got.ok && !got.wait), "the claim");
	const token = String(got!.token), ids: string[] = [];
	for (;;) {
		const event = (await ask(s, { cmd: "run-poll", token, idle: true })).event as { id: string } | undefined;
		if (!event) break;
		assert.equal((await ask(s, { cmd: "run-taken", token, id: event.id })).ok, true);
		ids.push(event.id);
	}
	return { id, token, ids, tool: (name: string, args: Record<string, unknown>) => ask(s, { cmd: "run-tool", token, tool: name, args }), done: (note = "forwarded the slip") => ask(s, { cmd: "run-done", token, note }) };
}
const ended = async (run: { id: string }) => {
	world.live.delete(world.pis.get(run.id)!.pid);
	await until(() => readRun(world.slot, "wA", run.id)?.outcome, "the run to end");
};
const sentTo = (id: string) => towerClient().sent.filter((m) => m.to === id).map((m) => m.text);
/** A coordinator's slip, as its call_tower reaches the tower, and the run that took it. */
async function tookSlip(texts: string[] = [slipA]) {
	const s = await started();
	world.sessions = [{ ...COORD, herdrLocation: loc("wA:p1") as never }];
	texts.forEach((text, n) => towerClient().incoming(COORD, { id: `m${n}`, content: { text: callTower(COORD, text) } } as never));
	const run = await claimed(s, 1);
	assert.equal(run.ids.length, texts.length);
	return { s, run };
}
const HELD = (event: string) => new RegExp(`^Car slip T-15 \\(web, head a{12}\\) from docs-main came in event ${event}, and no integrator took it from this run: forward it with boss_open_main \\{role: "integrator", request: the slip as it came, sender: "${COORD.id}"\\}`);

test("a new slip without a lane cannot go through the integrator's door", async () => {
	const text = slip({ coordinator: COORD.id, accept: "none", lane: undefined });
	const { run } = await tookSlip([text]);
	const refused = await run.tool("boss_open_main", { ...DOOR, request: text, sender: COORD.id });
	assert.equal(refused.ok, false);
	assert.match(String(refused.error), /sb: the slip has no lane: field/);
	assert.equal(sentTo("opened-1").length, 0);
});

test("a slip whose forward failed holds tower_done, naming the slip and the door, until the door forwards it; the hold is in the server log", async () => {
	const { s, run } = await tookSlip();
	// 2026-11-29 06:10Z: a tower_reply forward to an integrator the door did not name is refused, and the run went on to tower_done.
	world.sessions.push({ id: "01a21df7-0c04-757d-b1ef-7a4c62fb1cb4", name: "integ acme", herdrLocation: loc("wA:p9") as never });
	const refused = await run.tool("tower_reply", { to: "integ acme", message: slipA, forward: run.ids[0] });
	assert.equal(refused.ok, false, JSON.stringify(refused));
	assert.match(String(refused.error), /goes only to an integrator the door named/);
	const held = await run.done();
	assert.equal(held.ok, false, JSON.stringify(held));
	assert.match(String(held.error), HELD(run.ids[0]!));
	assert.match(String(held.error), new RegExp(`or tell docs-main why it does not go with tower_reply \\{to: "${COORD.id}", slip: "${run.ids[0]}", message\\}, then call tower_done again$`));
	assert.match(serverLog(), new RegExp(`slip-guard-held workspace=wA run=${run.id} event=${run.ids[0]}`));
	const opened = await run.tool("boss_open_main", { ...DOOR, request: slipA, sender: COORD.id });
	assert.equal(opened.ok, true, JSON.stringify(opened));
	assert.equal(bodyOf(sentTo("opened-1").at(-1)!), slipA);
	assert.equal((await run.done()).ok, true, "forwarded by the code: the run ends");
	await ended(run);
});

test("a forward the integrator's connection did not confirm is no forward: the door fails and tower_done stays held", async () => {
	const { run } = await tookSlip();
	// The broker answers a send to a pi that promised receipts only after that pi confirmed it (pi-intercom's acknowledgesReceipts): here the integrator takes its handoff, and the slip's receipt never comes.
	const client = towerClient(), send = client.send.bind(client);
	let confirm = false;
	client.send = async (to, options) => (fieldsOf(options.text)?.fwd && !confirm ? (client.sent.push({ to, text: options.text }), { id: options.messageId ?? "m", delivered: false, reason: "Receiver did not confirm receipt within 5000ms", delivery: "unknown" as const }) : send(to, options));
	const failed = await run.tool("boss_open_main", { ...DOOR, request: slipA, sender: COORD.id });
	assert.equal(failed.ok, false, JSON.stringify(failed));
	assert.match(String(failed.error), /did not take the slip: failed delivery_unknown Receiver did not confirm receipt/);
	assert.match(String((await run.done()).error), HELD(run.ids[0]!));
	confirm = true;
	assert.equal((await run.tool("boss_open_main", { ...DOOR, request: slipA, sender: COORD.id })).ok, true);
	assert.equal((await run.done()).ok, true);
});

test("a tower_send forward of the slip to another workspace's tower hands it on: the run ends", async () => {
	const { s, run } = await tookSlip();
	world.herdr.workspace("wB").label = "Beta";
	await ask(s, { cmd: "ensure-tower", workspace: "wB" });
	world.sessions.push({ id: "sb-tower-wb", name: "tower · Beta" } as never);
	assert.match(String((await run.done()).error), HELD(run.ids[0]!));
	const sent = await run.tool("tower_send", { workspace: "wB", message: slipA, forward: run.ids[0] });
	assert.equal(sent.ok, true, JSON.stringify(sent));
	assert.equal((await run.done()).ok, true);
});

test("telling the sender with tower_reply that names the slip lets the run end without a forward", async () => {
	const { run } = await tookSlip();
	assert.match(String((await run.done()).error), HELD(run.ids[0]!));
	const told = await run.tool("tower_reply", { to: COORD.id, slip: run.ids[0], message: "integration is off on this computer" });
	assert.equal(told.ok, true, JSON.stringify(told));
	assert.equal((await run.done()).ok, true);
});

test("the hold lets go of a slip whose sender is gone, logged", async () => {
	const gone = await tookSlip();
	// The broker lists the tower identities at least; an empty list is a broker that did not answer, and holds as the wait guard does.
	world.sessions = [{ id: "sb-tower-wa", name: "tower · Alpha" } as never];
	assert.equal((await gone.run.done()).ok, true, "nobody is left to forward it for");
	assert.match(serverLog(), new RegExp(`slip-guard-released workspace=wA run=${gone.run.id} event=${gone.run.ids[0]} why=sender-gone`));
});

test("the hold lets go of an older copy of a slip whose newer copy was forwarded, logged", async () => {
	// The coordinator sent the same slip twice before a run took them: the door forwards the newest, and the older copy is the same car.
	const twice = await tookSlip([slipA, slipA]);
	assert.equal((await twice.run.tool("boss_open_main", { ...DOOR, request: slipA, sender: COORD.id })).ok, true);
	assert.equal(fieldsOf(sentTo("opened-1").at(-1)!)!.fwd, twice.run.ids[1]);
	assert.equal((await twice.run.done()).ok, true);
	assert.match(serverLog(), new RegExp(`slip-guard-released workspace=wA run=${twice.run.id} event=${twice.run.ids[0]} why=same-slip`));
});

test("a run whose record is of a build before the acks, that took its slip before this server started, is not held: what it forwarded then is not known here", async () => {
	// A record of this build says what the run's calls settled, so the server's start lets nothing go (tests/run-settle.test.ts, F005); one without `acted` says nothing, as before 0.117.3's fix.
	const s = await started({ startedAt: Date.now() + 3_600_000 });
	world.sessions = [{ ...COORD, herdrLocation: loc("wA:p1") as never }];
	towerClient().incoming(COORD, { id: "m0", content: { text: callTower(COORD, slipA) } } as never);
	const run = await claimed(s, 1);
	const { acted: _acted, ...legacy } = readRun(world.slot, "wA", run.id)!;
	writeRun(world.slot, legacy);
	assert.equal((await run.done()).ok, true);
	assert.match(serverLog(), new RegExp(`slip-guard-released workspace=wA run=${run.id} event=${run.ids[0]} why=restart`));
});

test("no hold for what is no car slip: a car text sent as blocked, a shared note without a 40-hex head, and a train manifest that carries a slip", async () => {
	const texts = [
		{ text: slipA, why: "blocked" },
		{ text: "car: web | tickets: T-15 | branch: fix/t-15 | head: abc", why: "shared" },
		{ text: `train:\n  project: acme\n  app: web\n  code: 2026-11-29-a\n\n${slip({ head: SHA_B, coordinator: COORD.id })}`, why: "shared" },
	];
	const s = await started();
	world.sessions = [{ ...COORD, herdrLocation: loc("wA:p1") as never }];
	texts.forEach((t, n) => towerClient().incoming(COORD, { id: `m${n}`, content: { text: callTower(COORD, t.text, t.why) } } as never));
	const run = await claimed(s, 1);
	assert.ok(run.ids.length >= 2, `the calls were queued: ${run.ids.length}`);
	const done = await run.done();
	assert.equal(done.ok, true, JSON.stringify(done));
});

test("a local run's tower_reply finds the session by the 8-character id its brief shows; a shorter or shared prefix is refused, and an exact name still wins", async () => {
	const { run } = await tookSlip();
	const INTEG = "01a21df7-0c04-757d-b1ef-7a4c62fb1cb4";
	world.sessions.push({ id: INTEG, name: "integ acme", herdrLocation: loc("wA:p9") as never }, { id: "01a21dff-1111-7222-8333-944455556666", name: "other", herdrLocation: loc("wA:p8") as never }, { id: "x", name: "01a21df7", herdrLocation: loc("wA:p7") as never });
	const byName = await run.tool("tower_reply", { to: "01a21df7", message: "the name wins" });
	assert.equal(byName.ok, true, JSON.stringify(byName));
	assert.deepEqual((byName.details as { to: string }).to, "x");
	world.sessions = world.sessions.filter((x) => x.id !== "x");
	const short = await run.tool("tower_reply", { to: "01a21df7", message: "train 1129n waits for you" });
	assert.equal(short.ok, true, JSON.stringify(short));
	assert.deepEqual((short.details as { to: string }).to, INTEG);
	assert.match(String(short.text), /^Sent to integ acme\./);
	assert.equal(bodyOf(sentTo(INTEG).at(-1)!), "train 1129n waits for you");
	assert.match(String((await run.tool("tower_reply", { to: "01a21d", message: "too short" })).error), /No live session is named or has the id "01a21d"/);
	assert.match(String((await run.tool("tower_reply", { to: "01a21df", message: "seven" })).error), /No live session is named or has the id "01a21df"/);
	world.sessions.push({ id: "01a21df7-9999-7aaa-8bbb-ccccdddd0000", name: "twin", herdrLocation: loc("wA:p6") as never });
	assert.match(String((await run.tool("tower_reply", { to: "01a21df7", message: "two" })).error), /Several live sessions have an id that starts with "01a21df7": give the whole id/);
	assert.equal(sentTo("01a21df7-9999-7aaa-8bbb-ccccdddd0000").length, 0);
});

test("an ally run's tower_reply still names its target exactly: an id prefix finds no session", async () => {
	const s = await started();
	world.ally.level.set(DEV1, "dispatch");
	world.ally.add("m1", DEV1, "tell your integrator");
	world.sessions = [{ id: "01a21df7-0c04-757d-b1ef-7a4c62fb1cb4", name: "integ acme", herdrLocation: loc("wA:p9") as never }];
	world.expose?.allyWaiting("sb-tower-wa");
	const run = await claimed(s, 1);
	assert.equal(readRun(world.slot, "wA", run.id)!.device, DEV1);
	const got = await run.tool("tower_reply", { to: "01a21df7", message: "hello" });
	assert.equal(got.ok, false, JSON.stringify(got));
	assert.match(String(got.error), /No live session is named or has the id "01a21df7"/);
	assert.equal(sentTo("01a21df7-0c04-757d-b1ef-7a4c62fb1cb4").length, 0);
});

// Review of fix/forward-loss (FWD-F001..F003).

test("FWD-F001: a tower_send forward that reaches no session is no forward: the tool fails, and tower_done stays held", async () => {
	const { run } = await tookSlip();
	// No other workspace has a tower or a joined session: before the fix the answer was "Broadcast to 0 session(s)", and the slip counted as forwarded.
	const sent = await run.tool("tower_send", { message: slipA, forward: run.ids[0] });
	assert.equal(sent.ok, false, JSON.stringify(sent));
	assert.match(String(sent.error), new RegExp(`^forward ${run.ids[0]} reached no session: nothing was forwarded`));
	assert.match(String((await run.done()).error), HELD(run.ids[0]!));
});

test("FWD-F002: a corrected slip with the same head that comes after the first was forwarded is no copy of it: it holds tower_done until it goes out itself", async () => {
	const { s, run } = await tookSlip();
	assert.equal((await run.tool("boss_open_main", { ...DOOR, request: slipA, sender: COORD.id })).ok, true);
	// The coordinator corrects the slip's auth and sends it again, same car and head; this run takes it too.
	const corrected = slip({ coordinator: COORD.id, accept: "none", auth: '"ship it, corrected 11/29"' });
	towerClient().incoming(COORD, { id: "m9", content: { text: callTower(COORD, corrected) } } as never);
	let second: string | undefined;
	await until(async () => {
		const event = (await ask(s, { cmd: "run-poll", token: run.token, idle: true })).event as { id: string } | undefined;
		if (event) (assert.equal((await ask(s, { cmd: "run-taken", token: run.token, id: event.id })).ok, true), (second = event.id));
		return second !== undefined;
	}, "the corrected slip taken");
	const held = await run.done();
	assert.equal(held.ok, false, JSON.stringify(held));
	assert.match(String(held.error), HELD(second!));
	assert.doesNotMatch(serverLog(), /why=same-slip/);
	// The door forwards the newest slip of that sender and head: the corrected one.
	assert.equal((await run.tool("boss_open_main", { ...DOOR, request: corrected, sender: COORD.id })).ok, true);
	assert.equal(bodyOf(sentTo("opened-1").at(-1)!), corrected);
	assert.equal((await run.done()).ok, true);
});

test("FWD-F002: an older copy is let go only for a newer copy with the same text that went out: a newer corrected one leaves it held until its sender is told", async () => {
	// Two copies, the newer one corrected: the door forwards the newer, and the older (another text) still holds until its sender is told.
	const corrected = slip({ coordinator: COORD.id, accept: "none", auth: '"ship it, corrected 11/29"' });
	const { run } = await tookSlip([slipA, corrected]);
	assert.equal((await run.tool("boss_open_main", { ...DOOR, request: corrected, sender: COORD.id })).ok, true);
	assert.equal(fieldsOf(sentTo("opened-1").at(-1)!)!.fwd, run.ids[1]);
	assert.match(String((await run.done()).error), HELD(run.ids[0]!));
	assert.equal((await run.tool("tower_reply", { to: COORD.id, slip: run.ids[0], message: "your first slip of T-15 was replaced by the corrected one, which went to integ acme" })).ok, true);
	assert.equal((await run.done()).ok, true);
});

test("FWD-F003: a reply that names the slip and that the broker only queued (its session went offline after the look) fails, its queued copy is withdrawn, and it does not count as telling the sender", async () => {
	const { run } = await tookSlip();
	towerClient().deliver = { delivered: true, delivery: "queued" };
	const told = await run.tool("tower_reply", { to: COORD.id, slip: run.ids[0], message: "integration is off on this computer" });
	assert.equal(told.ok, false, JSON.stringify(told));
	assert.match(String(told.error), new RegExp(`^docs-main did not take the message: failed target_offline Session "${COORD.id}" went offline before delivery; the broker's queued copy was withdrawn$`));
	assert.equal(towerClient().cancelled.length, 1);
	assert.match(towerClient().cancelled[0]!, /^straw-boss-sb-tower-wa-/);
	assert.match(String((await run.done()).error), HELD(run.ids[0]!));
});

// Second review of fix/forward-loss (FWD-F003..F005).

test("FWD-F004: a reply settles only the slip it names: a reply that names none settles nothing, and the sender's other slip still holds tower_done", async () => {
	const slipB = slip({ coordinator: COORD.id, accept: "none", head: SHA_B, tickets: "T-16", branch: "fix/t-16" });
	const { run } = await tookSlip([slipA, slipB]);
	assert.equal((await run.tool("tower_reply", { to: COORD.id, message: "looking at your two cars" })).ok, true);
	assert.match(String((await run.done()).error), HELD(run.ids[0]!), "a reply that names no slip settles none");
	assert.equal((await run.tool("tower_reply", { to: COORD.id, slip: run.ids[0], message: "T-15 does not go: integration is off for web" })).ok, true);
	const held = await run.done();
	assert.equal(held.ok, false, JSON.stringify(held));
	assert.match(String(held.error), new RegExp(`^Car slip T-16 \\(web, head b{12}\\) from docs-main came in event ${run.ids[1]}, and no integrator took it from this run`));
});

test("FWD-F004: a reply's slip must be a car slip this run took from that very session", async () => {
	const { run } = await tookSlip();
	world.sessions.push({ id: "other-main", name: "other", herdrLocation: loc("wA:p5") as never });
	assert.match(String((await run.tool("tower_reply", { to: "other-main", slip: run.ids[0], message: "no" })).error), new RegExp(`^slip ${run.ids[0]} is no car slip that other sent this run`));
	assert.match(String((await run.tool("tower_reply", { to: COORD.id, slip: "0123456789abcdef", message: "no" })).error), /^slip 0123456789abcdef is no car slip that docs-main sent this run/);
	assert.match(String((await run.tool("tower_reply", { to: COORD.id, slip: run.ids[0], forward: run.ids[0], message: "no" })).error), /^Give slip or forward, not both/);
	assert.match(String((await run.done()).error), HELD(run.ids[0]!));
});

test("FWD-F003: a forward the broker handed to another session (a successor of the same name and folder) is no forward: the door fails as redirected, and tower_done stays held", async () => {
	const { run } = await tookSlip();
	// The integrator opens and takes its handoff; then the slip's receipt comes from another session.
	const client = towerClient(), send = client.send.bind(client);
	client.send = async (to, options) => ((client.receiptFrom = fieldsOf(options.text)?.fwd ? "integ-successor" : undefined), send(to, options));
	const moved = await run.tool("boss_open_main", { ...DOOR, request: slipA, sender: COORD.id });
	assert.equal(moved.ok, false, JSON.stringify(moved));
	assert.match(String(moved.error), /did not take the slip: failed redirected The broker handed it to session integ-successor, not to opened-1/);
	assert.match(String((await run.done()).error), HELD(run.ids[0]!));
});

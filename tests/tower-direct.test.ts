import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { bodyOf, fieldsOf } from "../src/header.ts";
import { callControl } from "../src/server/socket.ts";
import { readQueue } from "../src/server/towerstore.ts";
import { type Running, until } from "./server-world.ts";
import { TowerWorld } from "./tower-world.ts";
import { SHA_A, slip } from "./train-fixtures.ts";

// Tower direct (docs/specs/2026-12-02-tower-direct.md §1, §2): the sb server delivers by code a car slip to the project's integrator and a main's device wait to its device; the tower wakes only when code cannot,
// with sb's note on the same event. `towerRuns.direct: false` turns it all off.

let world: TowerWorld;
let dir = "";
const noted: { fwd: string; from: string; to: string[]; text: string }[] = [];
beforeEach(() => {
	world = new TowerWorld();
	world.setFlag(true);
	world.runTimers = { hold: 300 };
	noted.length = 0;
	dir = realpathSync(mkdtempSync(join(tmpdir(), "psb-direct-")));
	mkdirSync(join(dir, ".straw-boss"));
	mkdirSync(join(dir, ".git"));
	writeFileSync(join(dir, ".straw-boss", "apps.json"), JSON.stringify({ integration: { project: "acme" }, apps: [{ name: "web", dir: "apps/web", integration: { base: "develop" } }, { name: "api", dir: "apps/api", integration: { base: "develop", budget: 8 } }] }));
	world.herdr.workspace("wA").worktree = { checkout_path: dir };
});
afterEach(async () => {
	await world.close();
	rmSync(dir, { recursive: true, force: true });
});

type Reply = Record<string, unknown> & { ok: boolean; error?: string };
const ask = (r: Running, cmd: Record<string, unknown>) => callControl(r.handle.endpoint, world.record()!.secret, cmd as { cmd: string }).then((x) => x.reply as Reply);
const tower = () => world.client("sb-tower-wa")!;
const loc = (paneId: string) => ({ status: "ok", workspace: { id: "wA", label: "Alpha" }, tab: { id: "wA:t1", label: "work" }, paneId });
const COORD = { id: "main-1", name: "docs-main" };
const callTower = (from: { id: string; name: string }, text: string, why = "shared", extra = "") => `[straw net from=${from.name} id=${from.id} role=main workspace=Alpha kind=call_tower scope=tower to=x reply=none why=${why}${extra}] ${text}`;
const good = slip({ coordinator: "main-1", accept: "none" });

async function started() {
	const s = await world.start({ towers: { ...world.options().options.towers, cars: { noteForward: (f: never) => void noted.push(f), noteTrain() {}, remoteOf: async () => undefined, appRemotesOf: async () => ({}), appNamesOf: async () => [] } as never } });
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
	world.herdr.addPane("wA:p1", "wA:t1").tokens = { sb_role: "main" };
	world.sessions.push({ ...COORD, herdrLocation: loc("wA:p1") as never });
	return s;
}
/** An integrator that already runs: door-opened (`integ:acme`) or one of the project's own (no marker: the door forwards as before). */
const integrator = (id: string, pane: string, byDoor: boolean) => {
	world.herdr.addTab(`wA:t${pane.slice(4)}`, "integ", pane);
	Object.assign(world.herdr.pane(pane).tokens, { sb_role: "main", sb_duty: "integrator", ...(byDoor ? { sb_opened_by: "integ:acme" } : {}) });
	Object.assign(world.herdr.pane(pane), { cwd: dir });
	world.sessions.push({ id, name: byDoor ? "integ acme" : `integ-own-${id}`, herdrLocation: loc(pane) as never });
};
const logLines = (event: string) => { try { return readFileSync(join(world.stateDir, "server.log"), "utf8").split("\n").filter((l) => l.includes(` ${event} `)); } catch { return []; } };
const sentTo = (id: string) => tower().sent.filter((m) => m.to === id).map((m) => m.text);
const runs = () => [...world.pis.keys()].filter((k) => /^[0-9a-f]{16}$/.test(k));
const fwdOf = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 16);

test("a car slip goes by code to the live integrator, stamped with its sender; the car book holds the forward, the sender hears it, and no run starts", async () => {
	await started();
	integrator("integ-1", "wA:p9", true);
	tower().incoming(COORD, { id: "m1", content: { text: callTower(COORD, good) } } as never);
	await until(() => logLines("tower-direct").length === 1, "the direct line");
	assert.match(logLines("tower-direct")[0]!, /kind=slip from=main-1 outcome=delivered/);
	const forward = sentTo("integ-1").at(-1)!, f = fieldsOf(forward)!;
	assert.deepEqual([f.kind, f.fwd, f["fwd-from"]], ["tower_reply", fwdOf("m1"), "main-1"]);
	assert.equal(bodyOf(forward), good);
	assert.deepEqual(noted.map((n) => [n.fwd, n.from, n.to]), [[fwdOf("m1"), "main-1", ["integ-1"]]]);
	await until(() => sentTo("main-1").length === 1, "the sender's line");
	assert.match(bodyOf(sentTo("main-1")[0]!), /your car slip went to integ acme \(session integ-1\) as it came.*No tower run woke/);
	await until(() => tower().receipts.some((r) => r.messageId === "m1"), "the receipt");
	assert.deepEqual(readQueue(world.slot, "wA"), []);
	assert.deepEqual(runs(), []);
});

test("no integrator runs: the door opens one and the slip goes to it, with no run", async () => {
	await started();
	tower().incoming(COORD, { id: "m1", content: { text: callTower(COORD, good) } } as never);
	await until(() => logLines("tower-direct").length === 1, "the direct line");
	assert.match(logLines("tower-direct")[0]!, /outcome=delivered/);
	assert.equal(bodyOf(sentTo("opened-1").at(-1)!), good);
	assert.deepEqual(runs(), []);
});

test("a bad slip goes straight back to its sender with every reason: risk at another head, a uat: line, a coordinator that is not the sender; nothing forwarded, no run", async () => {
	await started();
	integrator("integ-1", "wA:p9", true);
	const bad = slip({ car: "api", coordinator: "main-7", accept: "none", uat: "/r/u.json", risk: `light @ ${"9".repeat(40)} | scope: web form | signals: one` });
	tower().incoming(COORD, { id: "m1", content: { text: callTower(COORD, bad) } } as never);
	await until(() => logLines("tower-direct").length === 1, "the direct line");
	assert.match(logLines("tower-direct")[0]!, /kind=slip from=main-1 outcome=refused/);
	await until(() => sentTo("main-1").length === 1, "the refusal");
	const line = bodyOf(sentTo("main-1")[0]!);
	assert.match(line, /risk @ 9{40} differs from slip head a{40}/);
	assert.match(line, /uat:/);
	assert.match(line, /names coordinator main-7, but main-1 sent it/);
	assert.equal(fieldsOf(sentTo("main-1")[0]!)?.kind, "tower_reply");
	assert.equal(sentTo("integ-1").length, 0);
	assert.deepEqual(noted, []);
	assert.deepEqual(runs(), []);
	assert.equal(SHA_A, "a".repeat(40));
});

test("the project keeps integrators of its own (ForwardAsBefore): the tower wakes once, with the slip and the door's words on one event", async () => {
	await started();
	integrator("own-1", "wA:p9", false);
	tower().incoming(COORD, { id: "m1", content: { text: callTower(COORD, good) } } as never);
	await until(() => readQueue(world.slot, "wA").length === 1, "one event");
	const e = readQueue(world.slot, "wA")[0]!;
	assert.match(String(e.note), /already runs an integrator of its own/);
	assert.equal(bodyOf(e.text), good);
	assert.match(logLines("tower-direct")[0]!, /outcome=fallback/);
	assert.equal(sentTo("own-1").length, 0);
	await until(() => runs().length === 1, "one run");
});

test("towerRuns.direct false: a car slip is queued for the tower as before", async () => {
	world.setDirect(false);
	await started();
	integrator("integ-1", "wA:p9", true);
	tower().incoming(COORD, { id: "m1", content: { text: callTower(COORD, good) } } as never);
	await until(() => readQueue(world.slot, "wA").length === 1, "the event");
	assert.equal(readQueue(world.slot, "wA")[0]!.note, undefined);
	assert.deepEqual(logLines("tower-direct"), []);
	assert.equal(sentTo("integ-1").length, 0);
});

test("a retry of a slip under the same id is delivered once", async () => {
	await started();
	integrator("integ-1", "wA:p9", true);
	const m = { id: "m1", content: { text: callTower(COORD, good) } } as never;
	tower().incoming(COORD, m);
	tower().incoming(COORD, m);
	await until(() => logLines("tower-direct").length >= 1, "the direct line");
	tower().incoming(COORD, { id: "m1~r1", content: { text: callTower(COORD, good) } } as never);
	await until(() => sentTo("main-1").length >= 1, "the sender's line");
	await new Promise((r) => setImmediate(r));
	assert.equal(sentTo("integ-1").filter((t) => fieldsOf(t)?.fwd).length, 1);
	assert.equal(noted.length, 1);
});

// --- device waits (§2) -----------------------------------------------------------------------------------------------------------------------------------------------------------

const DEV = "d".repeat(26);
const waitsCall = (text: string, extra = " waits-on=abcdef waits-owner=work-on waits-what=\"merge !13\"") => callTower(COORD, text, "blocked", extra);
const resolveAs = () => world.linkAnswers.set("device-resolve", (b) => (b.device === "abcdef" ? { ok: true, id: DEV, short: "abcdef", label: "mac", team: "t1" } : { ok: false, error: `no device ${String(b.device)}` }));
const sendOk = () => world.linkAnswers.set("send", (b) => ({ ok: true, text: "Sent.", details: { team: "t1", device: DEV, id: "e".repeat(32), asked: b.awaitsReply !== undefined, waited: b.wait !== undefined } }));

test("a local waitsOn call goes by code: an L<n> with raiser, owner, what and the derived event, a link send with the wait and the main's own words, the raiser told, and no run", async () => {
	await started();
	resolveAs();
	sendOk();
	tower().incoming(COORD, { id: "w1", content: { text: waitsCall("please merge !13 for the box main") } } as never);
	await until(() => logLines("tower-direct").length === 1, "the direct line");
	assert.match(logLines("tower-direct")[0]!, /kind=wait from=main-1 outcome=delivered/);
	const body = world.linkCalls.find((c) => c.body.op === "send")!.body;
	assert.deepEqual([body.device, body.text, body.reply], [DEV, "please merge !13 for the box main", true]);
	const wait = body.wait as { owner: string; what: string };
	assert.deepEqual([wait.owner, wait.what], ["work-on", "merge !13"]);
	const { readWaits } = await import("../src/server/linkwaits.ts");
	assert.deepEqual(readWaits(world.slot, "wA").entries.map((e) => [e.dir, e.state, e.raiser?.id, e.owner, e.what, e.event]), [["out", "open", "main-1", "work-on", "merge !13", fwdOf("w1")]]);
	await until(() => sentTo("main-1").length === 1, "the raiser told");
	assert.match(bodyOf(sentTo("main-1")[0]!), /Your wait L1 \(merge !13\) went to mac \(abcdef\)/);
	assert.equal(fieldsOf(sentTo("main-1")[0]!)?.kind, "link_wait_state");
	await until(() => tower().receipts.some((r) => r.messageId === "w1"), "the receipt");
	assert.deepEqual(readQueue(world.slot, "wA"), []);
	assert.deepEqual(runs(), []);
});

test("a wait on a device that does not resolve, or whose send fails, goes to the tower once with sb's note", async () => {
	await started();
	tower().incoming(COORD, { id: "w1", content: { text: waitsCall("please merge") } } as never);
	await until(() => readQueue(world.slot, "wA").length === 1, "one event");
	assert.match(String(readQueue(world.slot, "wA")[0]!.note), /could not send this wait itself: .*no holder in this world/);
	resolveAs();
	world.linkAnswers.set("send", () => ({ ok: false, error: "the box is offline" }));
	tower().incoming(COORD, { id: "w2", content: { text: waitsCall("please merge again") } } as never);
	await until(() => readQueue(world.slot, "wA").length === 2, "the second event");
	assert.match(String(readQueue(world.slot, "wA")[1]!.note), /the box is offline/);
	assert.deepEqual(logLines("tower-direct").map((l) => /outcome=(\w+)/.exec(l)![1]), ["fallback", "fallback"]);
});

test("a withdrawn wait (waits-cancel=yes) is recorded as a milestone and wakes nothing", async () => {
	await started();
	tower().incoming(COORD, { id: "c1", content: { text: callTower(COORD, "withdrawn: merged it myself", "milestone", " waits-on=abcdef waits-cancel=yes") } } as never);
	await until(() => logLines("tower-direct").length === 1, "the direct line");
	assert.match(logLines("tower-direct")[0]!, /kind=cancel from=main-1 outcome=delivered/);
	const { readBook } = await import("../src/server/logbook.ts");
	assert.deepEqual(readBook(world.stateDir, Date.now()).entries.map((e) => [e.kind, e.from.id]), [["milestone", "main-1"]]);
	assert.deepEqual(readQueue(world.slot, "wA"), []);
	assert.deepEqual(runs(), []);
});

test("towerRuns.direct false: a waitsOn call and a withdrawal are queued for the tower as before", async () => {
	world.setDirect(false);
	await started();
	resolveAs();
	sendOk();
	tower().incoming(COORD, { id: "w1", content: { text: waitsCall("please merge") } } as never);
	tower().incoming(COORD, { id: "c1", content: { text: callTower(COORD, "withdrawn", "milestone", " waits-on=abcdef waits-cancel=yes") } } as never);
	await until(() => readQueue(world.slot, "wA").length === 2, "both events");
	assert.equal(world.linkCalls.filter((c) => c.body.op === "send").length, 0);
	assert.deepEqual(logLines("tower-direct"), []);
});

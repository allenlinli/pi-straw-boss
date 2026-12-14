import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { bodyOf, fieldsOf } from "../src/header.ts";
import { callControl } from "../src/server/socket.ts";
import { readTowerRuns } from "../src/server/towerruns.ts";
import { readQueue } from "../src/server/towerstore.ts";
import { type Running, until } from "./server-world.ts";
import { TowerWorld } from "./tower-world.ts";
import { slip } from "./train-fixtures.ts";

// Tower direct, Phase 3 (docs/specs/2026-12-02-tower-direct.md §7): the switch per kind, a train opened and closed by code, the car notices a coordinator could not be told, and the capacity `quota` without the tower's copy.

let world: TowerWorld;
let dir = "";
beforeEach(() => {
	world = new TowerWorld();
	world.setFlag(true);
	world.runTimers = { hold: 300 };
	dir = realpathSync(mkdtempSync(join(tmpdir(), "psb-direct3-")));
	mkdirSync(join(dir, ".straw-boss"));
	mkdirSync(join(dir, ".git"));
	mkdirSync(join(dir, "apps/web"), { recursive: true });
	writeFileSync(join(dir, ".straw-boss", "apps.json"), JSON.stringify({ integration: { project: "acme" }, apps: [{ name: "web", dir: "apps/web", integration: { base: "develop", stages: ["merge"] } }] }));
	world.herdr.workspace("wA").worktree = { checkout_path: dir };
});
afterEach(async () => {
	await world.close();
	rmSync(dir, { recursive: true, force: true });
});

type Reply = Record<string, unknown> & { ok: boolean; error?: string };
const ask = (r: Running, cmd: Record<string, unknown>) => callControl(r.handle.endpoint, world.record()!.secret, cmd as { cmd: string }).then((x) => x.reply as Reply);
const tower = () => world.client("sb-tower-wa")!;
const loc = (paneId: string, tab = "wA:t1") => ({ status: "ok", workspace: { id: "wA", label: "Alpha" }, tab: { id: tab, label: "work" }, paneId }) as never;
const COORD = { id: "main-1", name: "docs-main" };
const callTower = (from: { id: string; name: string }, text: string, why = "shared", extra = "") => `[straw net from="${from.name}" id=${from.id} role=main workspace=Alpha kind=call_tower scope=tower to=x reply=expected why=${why}${extra}] ${text}`;
const logLines = (event: string) => { try { return readFileSync(join(world.stateDir, "server.log"), "utf8").split("\n").filter((l) => l.includes(` ${event} `)); } catch { return []; } };

async function started() {
	const s = await world.start({ towers: { ...world.options().options.towers, cars: { noteForward() {}, noteTrain() {}, remoteOf: async () => undefined, appRemotesOf: async () => ({}), appNamesOf: async () => [] } as never } });
	await s.handle.ready;
	await ask(s, { cmd: "ensure-tower", workspace: "wA" });
	world.herdr.addPane("wA:p1", "wA:t1").tokens = { sb_role: "main" };
	world.sessions.push({ ...COORD, herdrLocation: loc("wA:p1") });
	return s;
}

// --- the switch per kind ---------------------------------------------------------------------------------------------------------------------------------------------------------

test("towerRuns.direct reads false and true as before, and an object turns each kind off by its own key, a missing key on", () => {
	const at = (direct: unknown) => {
		writeFileSync(join(world.stateDir, "config.json"), JSON.stringify({ towerRuns: direct === undefined ? {} : { direct } }));
		return readTowerRuns(world.stateDir).direct;
	};
	mkdirSync(world.stateDir, { recursive: true });
	assert.deepEqual(at(undefined), { slip: true, wait: true, route: true, train: true });
	assert.deepEqual(at(true), { slip: true, wait: true, route: true, train: true });
	assert.deepEqual(at(false), { slip: false, wait: false, route: false, train: false });
	assert.deepEqual(at({ slip: false }), { slip: false, wait: true, route: true, train: true });
	assert.deepEqual(at({ wait: false, train: false, route: "no" }), { slip: true, wait: false, route: true, train: false });
});

test("towerRuns.direct { slip: false }: a car slip is queued for the tower as before, while a device wait still goes by code", async () => {
	world.setDirect({ slip: false });
	await started();
	world.linkAnswers.set("device-resolve", (b) => (b.device === "abcdef" ? { ok: true, id: "d".repeat(26), short: "abcdef", label: "mac", team: "t1" } : { ok: false, error: "no" }));
	world.linkAnswers.set("send", (b) => ({ ok: true, text: "Sent.", details: { team: "t1", device: "d".repeat(26), id: "e".repeat(32), asked: b.awaitsReply !== undefined, waited: b.wait !== undefined } }));
	tower().incoming(COORD, { id: "m1", content: { text: callTower(COORD, slip({ coordinator: "main-1", accept: "none" })) } } as never);
	tower().incoming(COORD, { id: "w1", content: { text: callTower(COORD, "please merge", "blocked", " waits-on=abcdef waits-owner=work-on waits-what=\"merge !13\"") } } as never);
	await until(() => readQueue(world.slot, "wA").length === 1 && logLines("tower-direct").length === 1, "the slip queued and the wait sent");
	assert.equal(readQueue(world.slot, "wA")[0]!.note, undefined);
	assert.match(readQueue(world.slot, "wA")[0]!.text, /car: web/);
	assert.match(logLines("tower-direct")[0]!, /kind=wait from=main-1 outcome=delivered/);
});

// --- trains (3.2) ----------------------------------------------------------------------------------------------------------------------------------------------------------------

const INTEG = { id: "integ-1", name: "integ acme" };
const CODE = "2026-12-02-q";
const carSlip = (ticket: string, head: string) => ["car: web", `tickets: ${ticket}`, `branch: fix/${ticket.toLowerCase()}`, `head: ${head}`, `tested-on: ${head}`, "migrations: none", "lane: normal", "deploy: none", "departs: next", "accept: none", `auth: "ship it"`, "coordinator: main-1"].join("\n");
const manifest = (code = CODE, head = "a".repeat(40)) => `${["train:", "project: acme", `code: ${code}`, "app: web", "base: develop", "stages: merge", "integrator: integ-1"].join("\n")}\n\n${carSlip("T-15", head)}`;
const sentTo = (id: string) => tower().sent.filter((m) => m.to === id).map((m) => m.text);
const runs = () => [...world.pis.keys()].filter((k) => /^[0-9a-f]{16}$/.test(k));
const trainTabs = () => world.herdr.commands("tab", "create").filter((a) => a.includes("STRAW_BOSS_ROLE=train"));
type Noted = { code: string; heads: string[]; integrator: string };

/** The server with the project's integrator in a tab of its own; a train's pi joins idle as `train-<n>`. */
async function trainServer(noted: Noted[] = []) {
	const s = await world.start({ towers: { ...world.options().options.towers, cars: { noteForward() {}, noteTrain: (t: Noted) => void noted.push(t), remoteOf: async () => undefined, appRemotesOf: async () => ({}), appNamesOf: async () => [] } as never } });
	await s.handle.ready;
	await ask(s, { cmd: "ensure-tower", workspace: "wA" });
	const orig = world.herdr.onAgentStart!;
	let n = 0;
	world.herdr.onAgentStart = (p, args) => {
		orig(p, args);
		if (args.includes("--sb-run")) return;
		p.tokens.sb_role = "train";
		Object.assign(p, { agent_status: "idle" });
		world.sessions.push({ id: `train-${++n}`, status: "idle", name: args[args.indexOf("--name") + 1]!, herdrLocation: loc(p.pane_id, p.tab_id) });
	};
	world.herdr.addTab("wA:t9", "integ", "wA:p9");
	Object.assign(world.herdr.pane("wA:p9").tokens, { sb_role: "main", sb_duty: "integrator" });
	Object.assign(world.herdr.pane("wA:p9"), { cwd: dir });
	world.sessions.push({ ...INTEG, herdrLocation: loc("wA:p9", "wA:t9") });
	world.herdr.addPane("wA:p1", "wA:t1").tokens = { sb_role: "main" };
	world.sessions.push({ ...COORD, herdrLocation: loc("wA:p1") });
	return s;
}
const sendManifest = (text: string, id = "t1", from = INTEG) => tower().incoming(from, { id, content: { text: callTower(from, text) } } as never);

test("a manifest from the project's integrator opens its train by code: the train has the manifest as it came, the car book its heads, the integrator hears the train's session id, and no run starts", async () => {
	const noted: Noted[] = [];
	await trainServer(noted);
	sendManifest(manifest());
	await until(() => logLines("tower-direct").length === 1, "the direct line");
	assert.match(logLines("tower-direct")[0]!, /kind=train from=integ-1 outcome=delivered/);
	assert.equal(trainTabs().length, 1);
	assert.ok(trainTabs()[0]!.includes(join(dir, "apps/web")));
	assert.ok(sentTo("train-1").at(-1)!.endsWith(`Request, verbatim:\n${manifest()}`), "the train is handed the manifest as the integrator sent it");
	assert.deepEqual(noted.map((n) => [n.code, n.heads, n.integrator]), [[CODE, ["a".repeat(40)], INTEG.id]]);
	await until(() => sentTo(INTEG.id).length === 1, "the integrator's answer");
	const answer = sentTo(INTEG.id)[0]!;
	assert.equal(fieldsOf(answer)?.kind, "tower_reply");
	assert.match(bodyOf(answer), /opened train 1202q of project acme \(session train-1\) on your manifest/);
	assert.notEqual((tower().sent.find((m) => m.to === INTEG.id) as { noWake?: boolean }).noWake, true, "the integrator waits for this answer, so it wakes");
	await until(() => tower().receipts.some((r) => r.messageId === "t1"), "the receipt");
	assert.deepEqual(readQueue(world.slot, "wA"), []);
	assert.deepEqual(runs(), []);
});

test("a second manifest with the same code is refused and the integrator hears the refusal; a retry of the first is opened once", async () => {
	await trainServer();
	sendManifest(manifest());
	await until(() => sentTo(INTEG.id).length === 1, "the first answer");
	sendManifest(manifest(), "t1~r1");
	sendManifest(manifest(CODE, "b".repeat(40)), "t2");
	await until(() => sentTo(INTEG.id).length === 2, "the second answer");
	assert.match(bodyOf(sentTo(INTEG.id)[1]!), /no train opened: The train 1202q of project acme is already open; a code is used once/);
	assert.equal(trainTabs().length, 1, "one train");
	assert.match(logLines("tower-direct")[1]!, /kind=train from=integ-1 outcome=refused/);
	assert.deepEqual(runs(), []);
});

test("a manifest from a main that is not the project's integrator, or from one named as it, goes to the tower once, with sb's note; nothing opens (the direct-on twin of train-run-open's F001)", async () => {
	await trainServer();
	sendManifest(manifest(), "t1", COORD);
	await until(() => readQueue(world.slot, "wA").length === 1, "one event");
	assert.match(String(readQueue(world.slot, "wA")[0]!.note), /sb did not open this train itself: main-1 is not the integrator of project acme \(integ-1\)/);
	assert.match(logLines("tower-direct")[0]!, /kind=train from=main-1 outcome=fallback/);
	world.herdr.addTab("wA:t5", "x", "wA:p5");
	world.herdr.pane("wA:p5").tokens.sb_role = "main";
	const spoof = { id: "spoof-1", name: INTEG.name };
	world.sessions.push({ ...spoof, herdrLocation: loc("wA:p5", "wA:t5") });
	sendManifest(manifest(), "t2", spoof);
	await until(() => readQueue(world.slot, "wA").length === 2, "the second event");
	assert.match(String(readQueue(world.slot, "wA")[1]!.note), /spoof-1 is not the integrator of project acme/);
	assert.equal(trainTabs().length, 0);
});

test("an integrator opened for a teammate's device opens no train by code, by its pane token: the tower wakes with sb's note (the direct-on twin of train-run-open's F001; a main a route table holds is the ally runs' before the gate)", async () => {
	await trainServer();
	world.herdr.pane("wA:p9").tokens.sb_opened_by = `link:${"d".repeat(26)}`;
	sendManifest(manifest());
	await until(() => readQueue(world.slot, "wA").length === 1, "one event");
	assert.match(String(readQueue(world.slot, "wA")[0]!.note), /No integrator of project acme runs on this computer/);
	assert.equal(trainTabs().length, 0);
});

test("a run's reopen of a code sb opened by code goes on the manifest sb kept: nothing new opens (the direct-on twin of train-run-open's F002 reopen)", async () => {
	const s = await trainServer();
	sendManifest(manifest());
	await until(() => sentTo(INTEG.id).length === 1, "the train opened");
	tower().incoming(COORD, { id: "go", content: { text: "go" } } as never);
	await until(() => runs().length === 1, "a run");
	const [id, pi] = [...world.pis.entries()].find(([k]) => /^[0-9a-f]{16}$/.test(k))!;
	let got: Reply | undefined;
	await until(async () => ((got = await ask(s, { cmd: "claim", runId: id, pane: pi.pane, pid: pi.pid, started: `T-${pi.pid}` })), got.ok && !got.wait), "the claim");
	const again = await ask(s, { cmd: "run-tool", token: got!.token, tool: "boss_open_main", args: { role: "train", request: manifest(CODE, "c".repeat(40)).replace(/^train:\n/, ""), sender: INTEG.id } });
	assert.equal(again.ok, true, JSON.stringify(again));
	assert.equal((again.details as { repeated?: true }).repeated, true);
	assert.equal(trainTabs().length, 1, "one train");
});

test("towerRuns.direct { train: false }: a manifest is queued for the tower as before, and nothing opens", async () => {
	world.setDirect({ train: false });
	await trainServer();
	sendManifest(manifest());
	await until(() => readQueue(world.slot, "wA").length === 1, "the event");
	assert.equal(readQueue(world.slot, "wA")[0]!.note, undefined);
	assert.deepEqual(logLines("tower-direct"), []);
	assert.equal(trainTabs().length, 0);
});

/** The board of a train that ended (`train end`), or that still runs. */
async function board(code: string, ended: boolean) {
	const { writeBoard, writeEnd } = await import("../src/train/board.ts");
	const at = new Date(Date.now() - 1000).toISOString();
	writeBoard(world.stateDir, { v: 1, project: "acme", app: "web", code, writer: { session: "train-1", pid: 4242, started: at }, updated: at, round: 1, cars: [], steps: [] });
	if (ended) writeEnd(world.stateDir, "acme", code, { v: 1, outcome: "none", reason: "merged nothing", evidence: "the board", by: "train-1", at: new Date().toISOString() });
}
const closeAsks = () => tower().frames.filter((f) => f.namespace === "straw-boss/control" && (f.payload as { type?: string }).type === "close-main");

test("preflight notice goes to the integrator; only its direct resend asks for a distinct retirement and waits for both exits", async () => {
	await trainServer();
	sendManifest(manifest());
	await until(() => sentTo(INTEG.id).length === 1, "opened");
	const old = { id: "train-1", name: "train 1202q" };
	const notice = callTower(old, "abort-before-assembly", "blocked").replace("reply=expected", "reply=none");
	tower().incoming(old, { id: "abort", content: { text: notice } } as never);
	await until(() => sentTo(INTEG.id).length === 2, "integrator notified");
	assert.match(sentTo(INTEG.id)[1]!, /retry-before-assembly: train-1/);
	assert.deepEqual(closeAsks(), []);
	sendManifest(`retry-before-assembly: train-1\n${manifest()}`, "t2");
	const frame = () => tower().frames.find(f => (f.payload as { type?: string }).type === "retire-train");
	await until(() => !!frame() || sentTo(INTEG.id).length > 2, "retire request");
	assert.ok(frame(), sentTo(INTEG.id).at(-1) ?? "no retire-train request");
	const proof = (frame()!.payload as { proof: { train: string; pane: string; sender: string } }).proof;
	assert.equal(proof.train, `acme/${CODE}`);
	assert.equal(proof.sender, INTEG.id);
	assert.equal(trainTabs().length, 1);
	answerClose(frame()!, true);
	world.sessions = world.sessions.filter(x => x.id !== old.id);
	world.herdr.panes = world.herdr.panes.filter(p => p.pane_id !== proof.pane);
	await until(() => sentTo(INTEG.id).length === 3, "replacement answer");
	assert.match(sentTo(INTEG.id).at(-1)!, /session train-2/);
	assert.ok(sentTo("train-2").at(-1)?.endsWith(`Request, verbatim:\n${manifest()}`));
	assert.deepEqual(readQueue(world.slot, "wA"), []);
	assert.deepEqual(runs(), []);
});

const landed = "train 1212o landed\nCar: MP-7134 403471e3 landed (train_car); head ancestor of origin/develop. Assembly clean, fetch-gen no diff.";
for (const [code, name, report] of [
	[CODE, "train 1202q", "train 1202q landed nothing: merged nothing"],
	["2026-12-12-o", "train 1212o", landed],
] as const) test(`${name}'s done milestone closes its pane once its board says it ended: recorded in the logbook, no run`, async () => {
	await trainServer();
	sendManifest(manifest(code));
	await until(() => sentTo(INTEG.id).length === 1, "the train opened");
	await board(code, true);
	const TRAIN = { id: "train-1", name };
	tower().incoming(TRAIN, { id: "d1", content: { text: callTower(TRAIN, report, "milestone").replace("reply=expected", "reply=none") } } as never);
	await until(() => closeAsks().length > 0 || readQueue(world.slot, "wA").length > 0, "close or queue");
	assert.equal(closeAsks().length, 1, "a car result is not a slip");
	const frame = closeAsks()[0]!;
	assert.equal((frame.payload as { to: string }).to, "train-1");
	tower().broker({ type: "extension_message", namespace: "straw-boss/control", fromSessionId: "train-1", payload: { version: 1, type: "close-main-result", to: "sb-tower-wa", reqId: (frame.payload as { reqId: string }).reqId, accepted: true } });
	world.sessions = world.sessions.filter((x) => x.id !== "train-1");
	await until(() => logLines("tower-direct").some((l) => /kind=train from=train-1 outcome=delivered why=closed/.test(l)), "the close line");
	const { readBook } = await import("../src/server/logbook.ts");
	assert.deepEqual(readBook(world.stateDir, Date.now()).entries.filter((e) => e.from.id === "train-1").map((e) => [e.kind, e.woke ?? false, e.text]), [["milestone", false, report.replace("\n", " ")]]);
	assert.deepEqual(readQueue(world.slot, "wA"), []);
	assert.deepEqual(runs(), []);
});

test("a train's milestone whose board does not say it ended wakes the tower once, with sb's note, and nothing is closed", async () => {
	await trainServer();
	sendManifest(manifest());
	await until(() => sentTo(INTEG.id).length === 1, "the train opened");
	await board(CODE, false);
	const TRAIN = { id: "train-1", name: "train 1202q" };
	tower().incoming(TRAIN, { id: "d1", content: { text: callTower(TRAIN, "land was refused: end me", "milestone").replace("reply=expected", "reply=none") } } as never);
	await until(() => readQueue(world.slot, "wA").length === 1, "one event");
	assert.match(String(readQueue(world.slot, "wA")[0]!.note), /sb did not close this train: its board does not say it ended/);
	assert.equal(closeAsks().length, 0);
});

// --- car notices an integrator hands the tower (3.3) ------------------------------------------------------------------------------------------------------------------------------

const handed = async (coordinator: string) => (await import("../src/carwait.ts")).handedWord({ state: "returned", ticket: "T-15", project: "acme", app: "web", coordinator, line: "returned: your car T-15 (aaaaaaaaaaaa) was returned: red unit tests. Rework the car and send a new slip." }, "the sb server restarted and holds neither the car nor its notice");
const fromInteg = async (coordinator: string, id = "n1", from = INTEG) => tower().incoming(from, { id, content: { text: callTower(from, await handed(coordinator), "blocked").replace("reply=expected", "reply=none") } } as never);

test("an integrator's returned notice sb could not confirm goes by code to its live coordinator, and the integrator hears it; no run", async () => {
	await trainServer();
	await fromInteg("main-1");
	await until(() => logLines("tower-direct").length === 1, "the direct line");
	assert.match(logLines("tower-direct")[0]!, /kind=notice from=integ-1 outcome=delivered why=main-1/);
	const told = sentTo("main-1").at(-1)!;
	assert.equal(fieldsOf(told)?.kind, "tower_reply");
	assert.match(bodyOf(told), /^sb: integ acme \(session integ-1\) could not confirm that this car notice reached you: returned: your car T-15 \(a{12}\) was returned: red unit tests\. Rework the car and send a new slip\.$/);
	await until(() => sentTo(INTEG.id).length === 1, "the integrator's line");
	assert.match(bodyOf(sentTo(INTEG.id)[0]!), /sb: told coordinator main-1 the notice of car T-15/);
	await until(() => tower().receipts.some((r) => r.messageId === "n1"), "the receipt");
	assert.deepEqual(readQueue(world.slot, "wA"), []);
	assert.deepEqual(runs(), []);
});

test("a coordinator that is gone, whose work a live main took over by a handover, gets its notice there; with no live successor the tower wakes once with sb's note", async () => {
	await trainServer();
	const { recordPath } = await import("../src/roles.ts");
	const file = "/sessions/2026-12-02T00-00-00-000Z_gone-1.jsonl";
	mkdirSync(join(world.stateDir, "roles"), { recursive: true });
	writeFileSync(recordPath(world.stateDir, file), JSON.stringify({ role: "main", pane: "wA:p90", tab: "wA:t90", workspace: "wA", file, at: 1, handedOver: { at: 2, to: "main-1" } }));
	await fromInteg("gone-1");
	await until(() => logLines("tower-direct").length === 1, "the direct line");
	assert.match(logLines("tower-direct")[0]!, /kind=notice from=integ-1 outcome=delivered why=main-1/);
	assert.match(bodyOf(sentTo("main-1").at(-1)!), /this car notice for coordinator gone-1, whose work you took over, reached you: returned: your car T-15/);
	await fromInteg("gone-2", "n2");
	await until(() => readQueue(world.slot, "wA").length === 1, "one event");
	assert.match(String(readQueue(world.slot, "wA")[0]!.note), /sb could not tell it itself: neither coordinator gone-2 nor a session that took its work over is live/);
	assert.match(logLines("tower-direct")[1]!, /kind=notice from=integ-1 outcome=fallback/);
});

test("the same words from a main that is no integrator go to the tower as before, with sb's note; towerRuns.direct { slip: false } queues an integrator's too", async () => {
	await trainServer();
	await fromInteg("main-1", "n1", COORD);
	await until(() => readQueue(world.slot, "wA").length === 1, "one event");
	assert.match(String(readQueue(world.slot, "wA")[0]!.note), /its sender is no integrator of this computer/);
	assert.equal(sentTo("main-1").length, 0);
	world.setDirect({ slip: false });
	await fromInteg("main-1", "n2");
	await until(() => readQueue(world.slot, "wA").length === 2, "the second event");
	assert.equal(readQueue(world.slot, "wA")[1]!.note, undefined);
	assert.equal(sentTo("main-1").length, 0);
});

// --- review round (RV-F002, RV-F003) ----------------------------------------------------------------------------------------------------------------------------------------------

test("RV-F002: a train whose open failed goes to the tower with the error and the word to tell the integrator, never to open it again (the opener keeps the failure)", async () => {
	const { directTrain } = await import("../src/server/towertrain.ts");
	const got = { queued: [] as string[], lines: [] as Record<string, string>[] };
	const call = { ws: "wA", from: INTEG, message: { id: "t1", text: callTower(INTEG, manifest()) }, reply: async () => undefined, queue: (n: string) => void got.queued.push(n), seen() {}, log: (_e: string, f: Record<string, string>) => void got.lines.push(f) };
	const net = { sessions: [{ ...INTEG, herdrLocation: { paneId: "p9" } }], ps: [{ pane_id: "p9", tokens: { sb_role: "main", sb_duty: "integrator" } }] } as never;
	await directTrain({ stateDir: dir, identity: "t", read: async () => net, open: async () => { throw new Error("The pi in pane wA:p3 did not become the train of its tab within 60 s"); }, close: async () => undefined }, call, { project: "acme", code: CODE });
	assert.match(got.queued[0]!, /^sb could not open this train: the open failed: The pi in pane wA:p3 did not become the train of its tab within 60 s\. Tell the integrator \(session integ-1\) with tower_reply, so it can send a new manifest; do not open it again/);
	assert.doesNotMatch(got.queued[0]!, /boss_open_main/);
	assert.equal(got.lines[0]!.outcome, "fallback");
});

/** A train opened by code whose board ended, and its done milestone sent `n` times under other ids. */
async function endedTrain(status = "idle") {
	await trainServer();
	sendManifest(manifest());
	await until(() => sentTo(INTEG.id).length === 1, "the train opened");
	await board(CODE, true);
	const p = world.herdr.panes.find((x) => x.tokens.sb_role === "train")!;
	Object.assign(p, { agent_status: status });
	return { id: "train-1", name: "train 1202q" };
}
const done = (t: { id: string; name: string }, id: string) => tower().incoming(t, { id, content: { text: callTower(t, "train 1202q landed nothing: merged nothing", "milestone").replace("reply=expected", "reply=none") } } as never);
const answerClose = (frame: { payload?: unknown }, accepted: boolean, reason?: string) => tower().broker({ type: "extension_message", namespace: "straw-boss/control", fromSessionId: "train-1", payload: { version: 1, type: "close-main-result", to: "sb-tower-wa", reqId: (frame.payload as { reqId: string }).reqId, accepted, ...(reason ? { reason } : {}) } });
const closeNotices = () => readQueue(world.slot, "wA").filter((e) => e.kind === "notice" && /sb could not close train 1202q/.test(e.text));

test("a car result never hides a slip or manifest, or changes a non-train's routing", async () => {
	const t = await endedTrain();
	for (const [id, sender, body] of [
		["inline", t, `${landed} ${carSlip("T-15", "a".repeat(40)).replaceAll("\n", " | ")}`],
		["slip", t, `${landed}\n${carSlip("T-15", "a".repeat(40))}`],
		["manifest", t, `${landed}\n${manifest()}`],
		["main", COORD, landed],
	] as const) {
		tower().incoming(sender, { id, content: { text: callTower(sender, body, "milestone").replace("reply=expected", "reply=none") } } as never);
		await until(() => readQueue(world.slot, "wA").some((e) => bodyOf(e.text) === body), `queued ${id}`);
	}
	assert.equal(closeAsks().length, 0);
});

test("RV-F003: a close the train refuses sends one train-close notice, and the tower wakes once", async () => {
	const t = await endedTrain();
	done(t, "d1");
	await until(() => closeAsks().length === 1, "the close ask");
	answerClose(closeAsks()[0]!, false, "it has a dialog open");
	await until(() => closeNotices().length === 1, "the notice");
	assert.match(closeNotices()[0]!.text, /after its done milestone: train 1202q will not close: it has a dialog open\. Close it with boss_close_main, or tell its integrator\./);
	assert.match(logLines("tower-direct").at(-1)!, /kind=train from=train-1 outcome=fallback why="close: train 1202q will not close/);
	await until(() => runs().length === 1, "one run");
	assert.equal(readQueue(world.slot, "wA").length, 1, "the milestone itself woke nothing");
});

test("RV-F003: a train pane that stays busy for 2 minutes is not closed: one train-close notice, on the world's clock", async () => {
	const t = await endedTrain("working");
	done(t, "d1");
	await until(() => closeNotices().length === 1, "the notice");
	assert.match(closeNotices()[0]!.text, /it stayed working for 2 min/);
	assert.ok(world.closeWait!.elapsed() >= 120_000, `the wait took ${world.closeWait!.elapsed()} ms of the world's clock`);
	assert.equal(closeAsks().length, 0);
});

test("RV-F003: a milestone from a train this tower asked stays with the run: recorded as waking it, no close by code", async () => {
	const t = await endedTrain();
	const { addExpect } = await import("../src/server/towerrunstore.ts");
	addExpect(world.slot, "wA", { to: t.id, name: t.name, at: Date.now(), first: "did the merge land?" }, Date.now());
	done(t, "d1");
	await until(() => readQueue(world.slot, "wA").length === 1, "the event");
	assert.equal(readQueue(world.slot, "wA")[0]!.note, undefined);
	assert.equal(closeAsks().length, 0);
	assert.ok(!logLines("tower-direct").some((l) => /from=train-1/.test(l)));
});

test("RV-F003: two done milestones of one train start one close: one close ask, and no false could-not-close notice", async () => {
	const t = await endedTrain();
	done(t, "d1");
	done(t, "d2");
	await until(() => logLines("tower-gate-quiet").filter((l) => /from=train-1/.test(l)).length === 2, "both recorded");
	await until(() => closeAsks().length >= 1, "the close ask");
	answerClose(closeAsks()[0]!, true);
	world.sessions = world.sessions.filter((x) => x.id !== "train-1");
	await until(() => logLines("tower-direct").some((l) => /from=train-1 outcome=delivered why=closed/.test(l)), "closed");
	assert.equal(closeAsks().length, 1, "one close loop per train");
	assert.deepEqual(closeNotices(), []);
	assert.equal(logLines("tower-direct").filter((l) => /from=train-1 outcome=fallback/.test(l)).length, 0);
});

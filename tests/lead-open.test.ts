import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { createQueue, createQueueWatch, queueDir, readTickets } from "../src/capqueue.ts";
import { capDir, writeDevice } from "../src/capacity.ts";
import { writeHeir } from "../src/carry.ts";
import { leadProject } from "../src/lead.ts";
import { newDispatch, withOffer } from "../src/pool/dispatch.ts";
import { claimItem, findItem, newUid, poolKey, postItemOnce, readItems, readPools } from "../src/pool/store.ts";
import { mirrorCopy } from "../src/pool/waitstore.ts";
import { readBook } from "../src/server/logbook.ts";
import { callControl } from "../src/server/socket.ts";
import { buildBrief, gatherMains } from "../src/server/towerbrief.ts";
import { readTopic, topicsDir } from "../src/topic.ts";
import { repos } from "./topic-fixture.ts";
import { TowerWorld } from "./tower-world.ts";

let world: TowerWorld;
beforeEach(() => { world = new TowerWorld(); world.setFlag(true); });
afterEach(() => world.close());
const session = "lead-abc123", request = "Port the parser\ncheck: npm run parser";
async function setup() {
	const r = repos(), dir = world.stateDir, ws = "wA";
	const s = await world.start({ startOf: p => `T-${p}` });
	await s.handle.ready;
	const ask = (cmd: string, extra: object) => callControl(s.handle.endpoint, world.record()!.secret, { cmd, ...extra }).then(x => x.reply!);
	assert.equal((await ask("ensure-tower", { workspace: ws })).ok, true);
	const add = (id: string, n: number, duty?: string, cwd = r.sb) => {
		const pane = world.herdr.addPane(`wA:p${n}`, `wA:t${n}`);
		pane.tokens = { sb_role: "main", ...(duty && { sb_duty: duty }) };
		Object.assign(pane, { cwd }); pane.processes = [{ pid: 200 + n, name: "pi" }];
		world.sessions.push({ id, name: id, cwd, herdrLocation: { status: "ok", workspace: { id: ws, label: "Alpha" }, tab: { id: pane.tab_id, label: id }, paneId: pane.pane_id } });
		return pane;
	};
	const lead = add(session, 71, "standing"), seat = join(dir, "leads", "pi-straw-boss", "main.lock");
	mkdirSync(join(dir, "leads", "pi-straw-boss"), { recursive: true });
	writeFileSync(seat, JSON.stringify({ train: session, step: 0, pid: process.pid, since: new Date().toISOString() }));
	const reg = await ask("cars-register", { session, pid: 271, started: "T-271", pane: lead.pane_id });
	assert.equal(reg.ok, true, JSON.stringify(reg));
	const open = (args: object, secret = reg.secret) => ask("lead-open", { args, secret });
	const started: string[] = [], orig = world.herdr.onAgentStart!;
	world.herdr.onAgentStart = (p, args) => {
		orig(p, args);
		if (args.includes("--sb-run")) return;
		const id = args[args.indexOf("--session-id") + 1]!;
		started.push(id); p.tokens.sb_role = "main";
		world.sessions.push({ id, name: "new", herdrLocation: { status: "ok", workspace: { id: ws, label: "Alpha" }, tab: { id: p.tab_id, label: "new" }, paneId: p.pane_id } });
	};
	return { open, ask, started, dir, seat, r, lead, add };
}

test("the registered lead opens a coordinator in its own checkout through the tower opener; retry has one owner and the logbook wakes no run", async () => {
	const w = await setup();
	const topic = { name: "parser", scope: "ASTs", repos: [w.r.sb] };
	const args = { request, topic, duty: "coordinator" };
	const replies = await Promise.all([w.open(args), w.open(args)]);
	assert.equal(replies.filter(r => r.ok).length, 1, JSON.stringify(replies));
	const { item, main, cwd } = replies.find(r => r.ok)!.details as Record<string, string>;
	assert.deepEqual(w.started, [main]); assert.equal(cwd, w.r.sb);
	const dispatch = findItem(w.dir, item!)!.item;
	assert.equal(dispatch.claim?.by, main);
	assert.equal(dispatch.dispatch?.requester.id, session);
	assert.equal(dispatch.task.anchor, "npm run parser");
	assert.equal(readTopic(topicsDir(w.dir), main!)!.scope, "ASTs");
	const lines = readBook(world.slot.dir, Date.now()).entries.filter(e => e.from.id === session && e.text.includes(item!));
	assert.equal(lines.length, 1); assert.equal(lines[0]!.to?.id, main);
	assert.equal(world.expose!.runs.status("wA")!.queued, 0);
	assert.equal([...world.pis.keys()].filter(k => /^[0-9a-f]{16}$/.test(k)).length, 0);
});

function submodule(w: Awaited<ReturnType<typeof setup>>) {
	const sub = join(w.r.sb, "apps", "fe2"), git = join(w.r.sb, ".git", "modules", "fe2");
	mkdirSync(git, { recursive: true }); writeFileSync(join(sub, ".git"), `gitdir: ${git}\n`);
	writeFileSync(join(git, "HEAD"), "ref: refs/heads/main\n");
	assert.equal(leadProject(sub).ok && (leadProject(sub) as { project: string }).project, "pi-straw-boss");
	return sub;
}

function hold(w: Awaited<ReturnType<typeof setup>>, sub: string) {
	w.add("requester", 72, "coordinator");
	const original = newDispatch({ event: "e", requester: { id: "requester" }, tower: "sb-tower-wa", body: request, cwd: sub, project: poolKey(sub).project, boss: { own: true }, uid: newUid(), now: Date.now() });
	postItemOnce(w.dir, withOffer(original, { to: session, by: "run", at: Date.now(), dlv: "one", tower: "sb-tower-wa" }));
	const claim = claimItem(w.dir, poolKey(sub).key, original.id, { by: session, now: Date.now() });
	assert.ok("item" in claim);
	return claim.item;
}

for (const wait of ["until", "waitsOn"]) test(`a lead keeps its claim when ${wait} prevents opening a coordinator`, async () => {
	const w = await setup(), it = hold(w, w.r.sb), key = poolKey(w.r.sb).key;
	const metadata = wait === "until" ? { until: new Date(Date.now() + 3 * 3600_000).toISOString() } : { waitsOn: "ticket:EX-4" };
	mirrorCopy(w.dir, key, it, { ...it.task, metadata: { ...it.task.metadata, ...metadata } }, Date.now());
	const before = findItem(w.dir, it.id)!.item;
	const r = await w.open({ pool: it.id });
	assert.deepEqual(findItem(w.dir, it.id)!.item, before);
	assert.match(String(r.error), /still waiting/);
	assert.deepEqual(w.started, []);
});

test("a lead hands a repository held only in another workspace to its tower without starting a tab", async () => {
	const w = await setup(), project = w.r.ttt;
	mkdirSync(join(project, ".straw-boss"));
	writeFileSync(join(project, ".straw-boss", "apps.json"), JSON.stringify({ integration: { project: "pi-straw-boss" } }));
	world.herdr.addPane("wB:p91", "wB:t91").cwd = project;
	const r = await w.open({ request, project });
	assert.equal(r.ok, true, JSON.stringify(r));
	const { item, handed } = r.details as { item: string; handed: string };
	assert.deepEqual([handed, w.started], ["sb-tower-wb", []]);
	const next = findItem(w.dir, item)!.item;
	assert.deepEqual([next.state, next.dispatch?.tower, next.dispatch?.handed?.from], ["open", handed, "sb-tower-wa"]);
});

test("a lead opens in its submodule, preserving the requester, body and check of the dispatch it holds", async () => {
	const w = await setup(), sub = submodule(w), original = hold(w, sub);
	const r = await w.open({ pool: original.id, project: sub });
	assert.equal(r.ok, true, JSON.stringify(r));
	const next = findItem(w.dir, original.id)!.item;
	assert.deepEqual([next.claim?.by, next.claim?.n, next.dispatch?.round, next.task.anchor, next.task.description], [w.started[0], 2, 2, original.task.anchor, original.task.description]);
	assert.equal((r.details as { cwd: string }).cwd, sub);
});

test("a lead cannot open another project, another kind, a fork, an adoption or unheld work; the registration alone cannot stand in for a lost seat", async () => {
	const w = await setup();
	for (const args of [{ role: "integrator" }, { role: "worker" }, { role: "train" }, { duty: "standing" }, { duty: "releaser" }, { fork: "x" }, { adopt: "x" }, { forward: "x" }]) {
		assert.match(String((await w.open({ request, ...args })).error), /coordinator/);
	}
	for (const args of [{ project: w.r.ttt }, { topic: { repos: [w.r.ttt] } }, { project: w.r.sb, topic: { repos: [w.r.sb, w.r.ttt] } }]) {
		assert.match(String((await w.open({ request, ...args })).error), /project/);
	}
	assert.match(String((await w.open({ pool: "p_aaaaaaaaaa" })).error), /hold/);
	assert.match(String((await w.open({ request }, "other")).error), /registered/);
	const other = w.add("another", 72, "standing");
	const reg = await w.ask("cars-register", { session: "another", pid: 272, started: "T-272", pane: other.pane_id });
	assert.equal(reg.ok, true, JSON.stringify(reg));
	assert.match(String((await w.open({ request }, reg.secret)).error), /lead seat/);
	w.lead.tokens.sb_duty = "coordinator";
	assert.match(String((await w.open({ request })).error), /lead seat/);
	w.lead.tokens.sb_duty = "standing"; rmSync(w.seat);
	assert.match(String((await w.open({ request })).error), /lead seat/);
	assert.deepEqual([w.started, readPools(w.dir)], [[], []]);
});

test("a tower stopped during the seat lookup cannot open or post on a stale snapshot", async () => {
	const w = await setup(), client = world.client("sb-tower-wa")!, list = client.listSessions;
	client.listSessions = async () => {
		client.listSessions = list;
		await world.expose!.stop();
		return list();
	};
	assert.match(String((await w.open({ request })).error), /lead seat/);
	assert.deepEqual([w.started, readPools(w.dir)], [[], []]);
});

test("a closing, linked or succeeded lead cannot open through its still valid registration", async () => {
	const w = await setup();
	w.lead.tokens.sb_closing = "1";
	assert.match(String((await w.open({ request })).error), /lead seat/);
	delete w.lead.tokens.sb_closing;
	w.lead.tokens.sb_opened_by = "link:peer";
	assert.match(String((await w.open({ request })).error), /lead seat/);
	delete w.lead.tokens.sb_opened_by;
	writeHeir(w.dir, session, "next", Date.now());
	assert.match(String((await w.open({ request })).error), /lead seat/);
	assert.deepEqual([w.started, readPools(w.dir)], [[], []]);
});

test("losing the seat after posting stops the claim and returns the new request to the tower", async () => {
	const w = await setup(), key = poolKey(w.r.sb).key, client = world.client("sb-tower-wa")!;
	const list = client.listSessions;
	client.listSessions = async () => {
		if (readItems(w.dir, key).length) rmSync(w.seat, { force: true });
		return list();
	};
	const r = await w.open({ request });
	assert.match(String(r.error), /lead seat/);
	assert.deepEqual(w.started, []);
	const items = readItems(w.dir, key);
	assert.equal(items.length, 1);
	const [it] = items;
	assert.deepEqual([it!.state, it!.dispatch?.tower, it!.dispatch?.returned?.round], ["open", "sb-tower-wa", 1]);
});

test("red queues one launch before posting; a worker-style grant names boss_open_main and is spent once", async () => {
	const w = await setup(), dir = capDir(join(w.dir, "board")), queue = queueDir(dir);
	const now = Date.now();
	writeDevice(dir, { v: 1, at: now, points: 1, load1: 99, cores: 8, ready: 0, open: 0, pressure: "red", unattended: false, mains: [] });
	for (let i = 0; i < 2; i++) assert.match(String((await w.open({ request })).error), /red.*queue/i);
	assert.deepEqual([w.started, readPools(w.dir)], [[], []]);
	assert.equal(readTickets(queue).length, 1);
	const [ticket] = readTickets(queue);
	assert.equal(createQueue(queue).find(session, ticket!.name), undefined, "a worker with the same name cannot use a main's grant");
	assert.doesNotMatch(ticket!.name, /parser/, "a dispatch's subject stays out of the shared launch queue");
	writeDevice(dir, { v: 1, at: now, points: 1, load1: 0, cores: 8, ready: 0, open: 0, pressure: "green", unattended: false, mains: [] });
	assert.match(String((await w.open({ request })).error), /waiting for a grant/);
	assert.deepEqual([w.started, readPools(w.dir)], [[], []]);
	assert.equal(readTickets(queue)[0]?.id, ticket!.id, "green pressure alone cannot jump the queue");
	const grant = createQueueWatch(queue).tick({ now, level: "green", live: new Set([session]), caps: [], log() {} });
	assert.match(grant.notices[0]!.text, /boss_open_main/);
	const r = await w.open({ request });
	assert.equal(r.ok, true, JSON.stringify(r));
	assert.equal(readTickets(queue).length, 0);
	assert.equal(w.started.length, 1);
});

test("tower rows name the live project lead and count coordinators across worktrees, not specialists, closing or linked mains; older coordinators have no duty", async () => {
	const w = await setup();
	w.add("old", 72); w.add("new", 73, "coordinator", w.r.wt);
	w.add("specialist", 74, "integrator"); w.add("closing", 75).tokens.sb_closing = "1";
	w.add("away", 76).tokens.sb_opened_by = "link:peer";
	w.add("other", 77, "coordinator", w.r.ttt);
	const gather = (within?: { project: string }) => gatherMains({ boardDir: join(w.dir, "board"), sessions: async () => world.sessions, now: Date.now, run: world.herdr.runFor("none"), workspace: world.herdr.workspaces[0]!, ledger: [], within });
	const rows = (await gather()).rows;
	const scope = `${"parser ".repeat(17)}not the GUI, not trains`;
	rows.find(r => r.main?.id === "old")!.main!.topic = scope;
	const brief = buildBrief({ label: "Alpha", workspace: "wA", identity: "sb-tower-wa", head: "Head", woken: "12:00", counts: {}, mains: rows, obligations: [], flags: [], tools: [], digest: [] });
	assert.ok(brief.includes(scope), "project facts do not cut into the row's topic budget");
	assert.equal(brief.match(/pi-straw-boss: 2 coordinators, lead lead-abc/g)?.length, 1);
	assert.ok(brief.indexOf("ttt: 1 coordinator") >= 0 && brief.indexOf("ttt: 1 coordinator") < brief.indexOf("lead-abc123"), "all project summaries precede the main rows");
	assert.deepEqual(rows.find(r => r.main?.id === "old")?.main?.project, { name: "pi-straw-boss", count: 2, lead: session });
	assert.deepEqual(rows.find(r => r.main?.id === "other")?.main?.project, { name: "ttt", count: 1 });
	assert.ok((await gather({ project: w.r.sb })).rows.every(r => !r.main?.project));
});

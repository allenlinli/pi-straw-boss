import assert from "node:assert/strict";
import { mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type { Session } from "../src/herdr.ts";
import { opener } from "../src/opener.ts";
import { newDispatch } from "../src/pool/dispatch.ts";
import { claimFile, findItem, poolKey, postItemOnce, readItems, readPools } from "../src/pool/store.ts";
import type { WorkEvent } from "../src/server/runevents.ts";
import { runTool, type ToolHost } from "../src/server/runtools.ts";
import { FakeHerdr } from "./fakes.ts";
import { repos } from "./topic-fixture.ts";

// Two submodules share a pool, but picking one must not launch in the other.
function rig() {
	const { root, sb: parent, ttt: other, wt, plain } = repos(), stateDir = join(root, "state");
	mkdirSync(stateDir);
	function app(name: string) {
		const dir = join(parent, "apps", name), admin = join(parent, ".git", "modules", name);
		mkdirSync(admin, { recursive: true });
		mkdirSync(dir);
		writeFileSync(join(dir, ".git"), `gitdir: ${admin}\n`);
		return dir;
	}
	const elves = app("pi-elves"), sb = app("pi-straw-boss"), herdr = new FakeHerdr();
	assert.equal(poolKey(sb).project, parent);
	herdr.workspaces[0]!.worktree = { checkout_path: elves };
	herdr.addPane("wA:p1", "wA:t1").cwd = elves;
	const sender = "requester", identity = "sb-tower-wa", sessions: Session[] = [{ id: sender, cwd: elves }], sent: string[] = [];
	const event: WorkEvent = { id: "event", kind: "boss", body: "Fix main launch", from: { id: "boss" } };
	const joinAs: { cwd?: string } = {};
	herdr.onAgentStart = (p, args) => {
		p.tokens.sb_role = "main";
		const id = args.includes("--session-id") ? args[args.indexOf("--session-id") + 1]! : "joined";
		sessions.push({ id, cwd: joinAs.cwd ?? p.cwd, herdrLocation: { paneId: p.pane_id, status: "idle" } });
	};
	const open = opener({ run: herdr.runFor("wA:p1"), sleep: async () => {}, workspaceId: "wA", stateDir, cwd: elves,
		sessions: async () => sessions, tower: () => ({ id: identity, name: "Alpha" }), send: async (_, text) => (sent.push(text), { status: "sent" }) });
	const host = { stateDir, identity, label: "Alpha", who: { workspace: "wA", device: "peer", level: "dispatch" }, now: Date.now, open,
		checkout: async () => elves, reach: { read: async () => ({ sessions, ps: herdr.panes }) }, workEvent: () => event } as unknown as ToolHost;
	const args = { sender, request: event.body };
	const launch = (input: object, kind: "local" | "ally" = "local") => runTool(host, kind, "boss_open_main", { ...args, ...input });
	const facts = async (input: object) => (await runTool(host, "local", "main-open-facts", { sender, ...input })).details as { folder: string };
	const items = () => readPools(stateDir).flatMap(p => readItems(stateDir, p.key));
	return { stateDir, wt, parent, elves, sb, other, plain, herdr, joinAs, sent, event, launch, facts, items, identity };
}

test("project picks the checkout before the model and posting, even with a broader topic; the claim, tab and answer agree", async () => {
	const r = rig(), repos = [r.elves, r.sb], project = r.sb;
	assert.equal((await r.facts({ project, repos, forward: r.event.id })).folder, project);
	assert.equal(r.items().length, 0);
	const done = await r.launch({ project, topic: { repos }, forward: r.event.id });
	const { item, cwd } = done.details as { item: string; cwd: string };
	const it = findItem(r.stateDir, item)!.item;
	assert.deepEqual([it.project, it.task.metadata?.cwd, it.state], [r.parent, project, "claimed"]);
	const move = readFileSync(claimFile(r.stateDir, poolKey(project).key, item, it.claim!.n), "utf8");
	assert.equal(JSON.parse(move).tasks[0].metadata.cwd, project);
	assert.equal(r.herdr.panes.at(-1)?.cwd, project);
	assert.equal(cwd, project);
	assert.ok(done.text.includes(project));
});

test("plain dispatch uses the explicit worktree, not the pool root or the workspace checkout", async () => {
	const r = rig(), alias = join(r.plain, "link");
	symlinkSync(r.wt, alias);
	const done = await r.launch({ project: alias });
	assert.equal(r.items()[0]?.task.metadata?.cwd, r.wt);
	assert.equal(r.herdr.panes.at(-1)?.cwd, r.wt);
	assert.ok(done.text.includes(r.wt));
});

test("a route is binding even inside the same pool, and keeps its finer-grained path", async () => {
	const r = rig(), route = join(r.sb, "src");
	Object.assign(r.event, { kind: "route", route, from: { id: "requester" } });
	const forward = r.event.id;
	await assert.rejects(r.facts({ forward, project: r.elves }), /project/);
	await assert.rejects(r.launch({ forward, project: r.elves }), /project/);
	assert.equal(r.items().length, 0);
	await r.launch({ forward, project: r.sb });
	assert.equal(r.items()[0]?.task.metadata?.cwd, route);
	assert.equal(r.herdr.panes.at(-1)?.cwd, r.sb);
});

test("a named route cannot silently default to the wrong checkout", async () => {
	const r = rig(), forward = r.event.id;
	Object.assign(r.event, { kind: "route", route: "pi-straw-boss", from: { id: "requester" } });
	await assert.rejects(r.launch({ forward }), /project/);
	await assert.rejects(r.launch({ forward, project: r.elves }), /project/);
	await r.launch({ forward, project: r.sb });
	assert.equal(r.herdr.panes.at(-1)?.cwd, r.sb);
});

test("no arbitrary cwd, conflicting topic, or silent first of several checkouts", async () => {
	const r = rig();
	for (const project of ["", "relative", r.plain, join(r.parent, "apps"), join(r.sb, "missing")]) {
		await assert.rejects(r.launch({ project }), /project/);
	}
	await assert.rejects(r.launch({ project: r.sb, topic: { repos: [r.elves] } }), /topic/);
	await assert.rejects(r.launch({ topic: { repos: [join(r.plain, "missing")] } }), /project|checkout/);
	await assert.rejects(r.launch({ topic: { repos: [r.plain, r.sb] } }), /project/);
	await assert.rejects(r.launch({ topic: { repos: [r.elves, r.sb] } }), /project/);
	assert.equal(r.items().length, 0);
	assert.equal(r.herdr.commands("tab", "create").length, 0);
});

test("a single existing non-Git project still dispatches through its own pool, but cannot override a selected checkout", async () => {
	const r = rig(), repos = [r.plain];
	assert.equal((await r.facts({ repos })).folder, r.plain);
	await assert.rejects(r.launch({ topic: { repos }, project: r.sb }), /topic/);
	assert.equal(r.items().length, 0);
	const done = await r.launch({ topic: { repos } });
	const [item] = r.items();
	assert.deepEqual([item?.project, item?.task.metadata?.cwd, r.herdr.panes.at(-1)?.cwd], [r.plain, r.plain, r.plain]);
	assert.ok(done.text.includes(r.plain));
});

test("a stored dispatch and a retry cannot be retargeted to another checkout", async () => {
	const r = rig(), pool = postItemOnce(r.stateDir, newDispatch({ event: r.event.id, requester: { id: "requester" }, tower: r.identity,
		body: r.event.body, project: r.parent, cwd: r.elves, now: Date.now(), uid: "t_aaaaaaaaaa" })).item.id;
	await assert.rejects(r.launch({ pool, project: r.sb }), /project/);
	await assert.rejects(r.launch({ forward: r.event.id, project: r.other }), /project/);
	assert.deepEqual(r.items().map(it => [it.id, it.state]), [[pool, "open"]]);
	assert.equal(r.herdr.commands("tab", "create").length, 0);
});

test("an explicit project still goes to the workspace holding it", async () => {
	const r = rig();
	r.herdr.addPane("wB:p1", "wB:t1").cwd = r.other;
	const done = await r.launch({ project: r.other });
	assert.equal((done.details as { handed?: string }).handed, "wB");
	assert.equal(r.herdr.commands("tab", "create").length, 0);
});

test("if pi joins in a different folder the request is never delivered and the claim goes back", async () => {
	const r = rig();
	r.joinAs.cwd = r.elves;
	await assert.rejects(r.launch({ project: r.sb, topic: { repos: [r.sb] } }), error => String(error).includes(r.elves) && String(error).includes(r.sb));
	assert.equal(r.sent.length, 0);
	assert.equal(r.herdr.commands("pane", "close").length, 1);
	assert.equal(r.items()[0]?.state, "open");
});

test("ally, standing and pool-off opens do not gain project routing", async () => {
	const r = rig(), project = r.sb;
	await assert.rejects(r.launch({ project, sender: "link:peer" }, "ally"), /project/);
	await assert.rejects(r.launch({ duty: "standing", project }), /project/);
	writeFileSync(join(r.stateDir, "config.json"), JSON.stringify({ pool: { enabled: false } }));
	await assert.rejects(r.launch({ project }), /project/);
	assert.equal(r.herdr.commands("tab", "create").length, 0);
});

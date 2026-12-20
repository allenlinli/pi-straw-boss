import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const load = (file: string) => import(new URL(`../orca-plugin/${file}`, import.meta.url).href);
const identity = (handle: string) => ({ handle, worktreeId: "p::/private/repo", incarnationId: handle + "-generation" });
const agent = (terminalId: string) => ({ terminalId, agent: "pi", state: "idle", title: "private task", sessionId: terminalId + "-session" });
interface Row { id: string; name: string; status: string; children: Row[] }
async function world(t: test.TestContext) {
	const { start } = await load("worker.mjs");
	assert.ok(process.env.SB_TEST_ROOT && homedir().startsWith(process.env.SB_TEST_ROOT));
	const root = mkdtempSync(join(homedir(), "net-"));
	const dir = join(root, "straw-boss/orca-net");
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	const file = join(dir, randomUUID() + ".json");
	const record = { version: 1, pid: process.pid, updatedAt: 100000, parent: identity("term_a"), children: [{ ...identity("term_b"), name: "review", role: "reviewer" }] };
	const save = (path = file) => writeFileSync(path, JSON.stringify(record), { mode: 0o600 });
	save();
	const workspace = { id: "opaque", projectId: "p", name: "same", hostId: "local", path: "/private/repo", kind: "worktree" };
	const state = { projectKind: "git", handles: ["term_a", "term_b", "term_c"], now: record.updatedAt, truncated: false, workspaces: [workspace], agents: [agent("term_a"), { ...agent("term_b"), state: "waiting" }], during: () => {} };
	const focused: unknown[] = [];
	const handlers = new Map<string, (input: unknown, context: object) => Promise<{ projects: { worktrees: { agents: Row[] }[] }[] }>>();
	const events = new Map<string, () => void>();
	const posts: string[] = [];
	const stop = start({
		panels: { handle: (key: string, fn: never) => { handlers.set(key, fn); return { dispose: () => handlers.delete(key) }; }, post: (name: string) => posts.push(name) },
		events: { on: (key: string, fn: () => void) => { events.set(key, fn); return { dispose: () => events.delete(key) }; } },
		host: { call: async (method: string, input: unknown) => {
			if (method === "workspace.list") return { workspaces: state.workspaces, truncated: false };
			if (method === "project.list") return { projects: [{ id: "p", name: "same", hostId: "local", kind: state.projectKind, path: "/private/repo" }], truncated: false };
			if (method === "terminal.focus") { focused.push(input); return { focused: true }; }
			assert.deepEqual(input, { workspaceId: "opaque" });
			if (method === "agents.list") { state.during(); return { agents: state.agents }; }
			assert.equal(method, "terminal.list");
			return { terminals: state.handles.map(id => ({ id })), truncated: state.truncated };
		} },
	}, root, () => state.now);
	t.after(stop);
	const request = (key: string, input = {}) => handlers.get(key)!(input, { signal: new AbortController().signal });
	const rows = async () => {
		const tree = await request("net.tree");
		assert.doesNotMatch(JSON.stringify(tree), /private|term_|opaque/);
		return tree.projects.flatMap(p => p.worktrees.flatMap(w => w.agents));
	};
	return { state, save, record, file, dir, focused, rows, focus: (id: string) => request("net.focus", { id }), events, posts, stop };
}

test("local pi, not titles; host waiting needs attention; only issued ids can focus", async t => {
	const w = await world(t);
	w.state.agents.push(agent("term_c"), { ...agent("term_d"), agent: "codex", title: "pi" });
	const rows = await w.rows();
	assert.equal(rows.length, 2);
	assert.equal(rows[0].status, "idle");
	const child = rows[0].children[0];
	assert.equal(child.name, "review");
	assert.equal(child.status, "blocked");
	await w.focus("term_c");
	await w.focus(child.id);
	assert.deepEqual(w.focused, [{ terminalId: "term_b" }]);
	w.state.agents[0].sessionId = "replacement";
	await w.focus(child.id);
	assert.equal(w.focused.length, 1);
});

test("recheck after host I/O: lease boundary, conflict, changed incarnation, missing parent", async t => {
	const w = await world(t);
	w.state.now += 30000;
	const id = (await w.rows())[0].children[0].id;
	w.state.during = () => { w.state.now++; };
	await w.focus(id);
	w.state.during = () => {};
	for (const age of [-1, 30001]) {
		w.state.now = w.record.updatedAt + age;
		assert.ok((await w.rows()).every(r => !r.children.length));
	}
	w.state.now = w.record.updatedAt;
	const again = (await w.rows())[0].children[0].id;
	w.record.children[0].incarnationId += "new";
	w.save();
	await w.focus(again);
	w.save(join(w.dir, randomUUID() + ".json"));
	assert.ok((await w.rows()).every(r => !r.children.length));
	w.state.agents.shift();
	assert.ok((await w.rows()).every(r => !r.children.length));
	assert.deepEqual(w.focused, []);
});

test("duplicates, remote, changed path and truncation cannot redirect a click", async t => {
	const w = await world(t);
	const id = (await w.rows())[0].id;
	const workspace = w.state.workspaces[0];
	w.state.truncated = true;
	await w.focus(id);
	w.state.truncated = false;
	w.state.agents.push(agent("term_a"));
	await w.focus(id);
	assert.ok((await w.rows()).every(r => !r.children.length));
	w.state.agents.pop();
	workspace.hostId = "ssh:remote";
	assert.deepEqual(await w.rows(), []);
	workspace.hostId = "local";
	workspace.path += "2";
	assert.ok((await w.rows()).every(r => !r.children.length));
	assert.deepEqual(w.focused, []);
});

test("a verified child can dispatch a verified grandchild; incompatible generations never join", async t => {
	const w = await world(t);
	w.state.agents.push(agent("term_c"));
	w.record.parent = identity("term_b");
	w.record.children = [{ ...identity("term_c"), role: "worker", name: "review" }];
	const second = join(w.dir, randomUUID() + ".json");
	w.save(second);
	const [root] = await w.rows();
	const child = root.children[0], grandchild = child.children[0];
	await w.focus(child.id);
	await w.focus(grandchild.id);
	assert.deepEqual(w.focused, [{ terminalId: "term_b" }, { terminalId: "term_c" }]);
	w.record.parent.incarnationId += "changed";
	w.save(second);
	await w.focus(grandchild.id);
	assert.equal(w.focused.length, 2);
	assert.equal((await w.rows())[0].children.length, 0);
});

test("folder project leases require exact paths on both endpoints, including at click time", async t => {
	const w = await world(t);
	w.state.projectKind = "folder";
	const space = w.state.workspaces[0];
	space.kind = "folder";
	const [parent] = await w.rows();
	assert.equal(parent.children.length, 1);
	const child = parent.children[0];
	await w.focus(parent.id);
	await w.focus(child.id);
	for (const endpoint of [w.record.parent, w.record.children[0]]) {
		endpoint.worktreeId += "2";
		w.save();
		await w.focus(child.id);
		if (endpoint === w.record.parent) await w.focus(parent.id);
		endpoint.worktreeId = "p::/private/repo";
		w.save();
	}
	w.record.children[0].worktreeId = "folder:p";
	w.save();
	await w.focus(child.id);
	w.record.children[0].worktreeId = w.record.parent.worktreeId;
	w.save();
	w.state.workspaces.push({ ...space, id: "other" });
	await w.focus(child.id);
	w.state.workspaces.pop();
	w.state.now += 30001;
	await w.focus(child.id);
	w.state.now = w.record.updatedAt;
	space.path += "2";
	w.record.parent.worktreeId = w.record.children[0].worktreeId = `p::${space.path}`;
	w.save();
	assert.ok((await w.rows()).every(row => !row.children.length));
	assert.deepEqual(w.focused, [{ terminalId: "term_a" }, { terminalId: "term_b" }]);
});

test("folder leases, duplicate handles, events racing a click and disposal", async t => {
	const w = await world(t);
	w.state.projectKind = "folder";
	Object.assign(w.state.workspaces[0], { kind: "folder", hostId: null });
	w.record.parent.worktreeId = w.record.children[0].worktreeId = "folder:p";
	w.save();
	const id = (await w.rows())[0].children[0].id;
	w.state.handles.push("term_b");
	await w.focus(id);
	w.state.handles.pop();
	w.state.during = () => w.events.get("workspace.removed")!();
	await w.focus(id);
	assert.deepEqual(w.focused, []);
	w.stop();
	assert.equal(w.events.size, 0);
});

test("only private UUID regular records; no cleanup", async t => {
	const w = await world(t);
	const tmp = join(w.dir, "ignored.tmp");
	w.save(tmp);
	chmodSync(w.file, 0o644);
	assert.ok((await w.rows()).every(r => !r.children.length));
	unlinkSync(w.file);
	symlinkSync(tmp, w.file);
	assert.ok((await w.rows()).every(r => !r.children.length));
	unlinkSync(w.file);
	w.save();
	chmodSync(w.dir, 0o755);
	assert.ok((await w.rows()).every(r => !r.children.length));
});

test("frame schedules lease refresh, recovers and cancels heartbeat on close", async () => {
	const { createNet } = await load("panel.js");
	let attempts = 0;
	const timers = new Map<number, () => void>();
	const panel = createNet({
		on: () => {}, onView: () => {}, now: () => 0,
		request: () => ({ offline: ++attempts === 2, projects: [], refreshMs: 1234 }),
		setTimer: (fn: () => void, ms: number) => { timers.set(ms, fn); return ms; }, clearTimer: (ms: number) => timers.delete(ms),
	});
	panel.start();
	await Promise.resolve();
	timers.get(1234)!();
	timers.delete(1234);
	await Promise.resolve();
	timers.get(2000)!();
	timers.delete(2000);
	await Promise.resolve();
	assert.ok(timers.has(1234));
	panel.dispose();
	assert.equal(timers.size, 0);
});

test("collapsed verified unknown does not imply an unverified pane", async () => {
	const { parseTree, viewOf } = await load("panel.js");
	for (const verified of [true, false]) {
		const a = { id: "a", name: "pi", verified, status: "unknown" };
		const tree = parseTree({ projects: [{ id: "p", name: "p", worktrees: [{ id: "w", name: "w", agents: [a] }] }] });
		const row = viewOf(tree, new Set(['["p","p"]']), "en").rows[0];
		assert.equal(row.title, verified ? "p · Unknown" : "p · Unverified");
	}
});

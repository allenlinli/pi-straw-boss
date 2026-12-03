import assert from "node:assert/strict";
import { mkdirSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { findItem, postItem } from "../src/pool/store.ts";
import { workspaceOpen, type WorkspaceOpenDeps } from "../src/server/headopen.ts";
import { headHost, headTool, type HeadPort } from "../src/server/headtools.ts";
import { openTowerFor } from "../src/server/opentower.ts";
import { runTool, type ToolHost } from "../src/server/runtools.ts";
import { TowerWorld } from "./tower-world.ts";

// The head tower's last resort (docs/specs/2026-12-02-todo-pool.md, change log, "Offers by target"; the boss, 2026-12-03: 「head tower 的最終手段是開一個 workspace and tower 來處理這個新工作」): `workspace_open` makes a new
// workspace with its tower at the project's folder, never reusing an open one, tells that tower of the pool item, logs it, and leaves one line on the boss's board. Only the head has it.

let world: TowerWorld, base: number;
beforeEach(() => {
	world = new TowerWorld();
	world.setFlag(true);
	base = world.herdr.workspaces.length;
});
afterEach(() => world.close());

/** The project, with a workspace of it already open (wX, a pane inside it). */
function project() {
	const dir = join(world.root, "home", "project");
	mkdirSync(dir, { recursive: true });
	world.herdr.workspaces.push({ workspace_id: "wX", label: "mine", tokens: {} });
	world.herdr.addTab("wX:t1", "work");
	world.herdr.addPane("wX:p1", "wX:t1");
	Object.assign(world.herdr.pane("wX:p1"), { cwd: realpathSync(dir) });
	return realpathSync(dir);
}
const towerDeps = () => ({ home: join(world.root, "home"), agentDir: join(world.root, "home", ".pi", "agent"), run: world.herdr.runFor("none"), ensure: (r: Parameters<NonNullable<typeof world.expose>["ensure"]>[0]) => world.expose!.ensure(r), now: () => Date.now() });

test("mode new: an open workspace of the project is not reused; a new one is made at its root with its tower", async () => {
	const s = await world.start();
	await s.handle.ready;
	const dir = project();
	assert.deepEqual(await openTowerFor(towerDeps(), dir), { workspace: "wX", created: false }, "the default reuses it");
	const made = (await openTowerFor(towerDeps(), dir, undefined, "new"))!;
	assert.equal(made.created, true);
	assert.notEqual(made.workspace, "wX");
	assert.equal(world.herdr.workspaces.length, base + 2);
	assert.equal(world.herdr.panes.find((p) => p.workspace_id === made.workspace)?.cwd, dir);
	assert.ok(world.expose!.status().some((r) => r.workspace === made.workspace), "with its tower");
	await assert.rejects(openTowerFor(towerDeps(), dir, "wX", "new"), /no name/);
});

test("the head opens one for a pool item: its tower is told, the open is logged, and the boss's board has one line", async () => {
	const s = await world.start();
	await s.handle.ready;
	const dir = project(), it = postItem(world.stateDir, { project: dir, task: { subject: "billing export" }, by: "boss", now: Date.now() });
	const notices: { workspace: string; text: string; key: string }[] = [], logged: Record<string, unknown>[] = [];
	const deps: WorkspaceOpenDeps = { ...towerDeps(), stateDir: world.stateDir, log: (event, facts) => logged.push({ event, ...facts }), notice: (workspace, text, key) => (notices.push({ workspace, text, key }), true) };
	const head = headHost({} as ToolHost, { openWorkspace: (a: Record<string, unknown>) => workspaceOpen(deps, a) } as unknown as HeadPort);
	const done = await headTool(head, "workspace_open", { project: dir, why: "no workspace's mains cover billing", item: it.id });
	const ws = (done.details as { workspace: string }).workspace;
	assert.notEqual(ws, "wX", "not the open one");
	assert.equal(world.herdr.workspaces.length, base + 2);
	assert.deepEqual(notices.map((n) => n.workspace), [ws]);
	assert.ok(notices[0]!.text.includes(it.id) && notices[0]!.text.includes('pool {"action":"claim"'));
	assert.deepEqual(logged.map((l) => [l.event, l.workspace, l.item]), [["head-workspace-open", ws, it.id]]);
	const lines = readdirSync(join(world.stateDir, "capacity")).filter((f) => f.startsWith("workspace-open-"));
	assert.equal(lines.length, 1);
	assert.match(JSON.parse(readFileSync(join(world.stateDir, "capacity", lines[0]!), "utf8")).line.now, /billing/);
	await assert.rejects(headTool(head, "workspace_open", { project: join(world.root, "home"), why: "x", item: it.id }), /open that project's folder/, "an item of another project opens nothing");
	assert.equal(world.herdr.workspaces.length, base + 2);
	await assert.rejects(headTool(head, "workspace_open", { project: dir, why: "again", item: it.id }), /opened a workspace for pool item .* already/, "R-F003: one open per item and round");
	assert.equal(world.herdr.workspaces.length, base + 2);
	assert.ok(findItem(world.stateDir, it.id)!.item.history.some((h) => h.what === "workspace-opened" && h.n === 0));
});

test("a workspace tower's run, and an ally run, have no workspace_open", async () => {
	for (const kind of ["local", "ally"] as const) await assert.rejects(runTool({ who: { workspace: "wX" } } as unknown as ToolHost, kind, "workspace_open", { project: "/tmp", why: "x" }), /No such tool/, kind);
	const { HEAD_TOWER_TOOLS, RUN_TOWER_TOOLS } = await import("../src/runallow.ts");
	assert.ok((HEAD_TOWER_TOOLS as readonly string[]).includes("workspace_open"));
	assert.ok(!(RUN_TOWER_TOOLS as readonly string[]).includes("workspace_open"));
});

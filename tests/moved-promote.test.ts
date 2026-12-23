import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { recordPath, type RoleRecord } from "../src/roles.ts";
import { type Agent, World } from "./fakes.ts";

let world = new World();
afterEach(async () => {
	await world.stopAll();
	world = new World();
});
const channel = (tab: string) => `straw-boss/tab/${Buffer.from(tab).toString("hex")}`;
const main = (tab: string) => (world.broker.states.get(channel(tab))?.payload as { main?: string } | undefined)?.main;
const start = async (id: string, pane: string, tab = "wA:t1") => {
	const agent = world.agent({ id, pane, tab });
	agent.file = join(world.stateDir, `${id}.jsonl`);
	await agent.start();
	return agent;
};
// A move may give the terminal a new pane id. Intercom follows the session; the environment still names the original pane.
const move = (agent: Agent, tab: string, pane = agent.pane) => {
	Object.assign(world.herdr.pane(agent.pane), { tab_id: tab, workspace_id: tab.split(":")[0], pane_id: pane });
	agent.pane = pane;
};

test("only a chatter on a vacant tab sees boss_promote, from its first prompt and after a move", async () => {
	const lead = await start("lead", "wA:p1");
	const visible = async (agent: Agent) => {
		await agent.run();
		assert.ok(agent.tools.has("boss_promote"), "registration stays in place across role changes");
		return agent.active?.includes("boss_promote");
	};
	assert.equal(await visible(lead), true);
	await lead.promote();
	assert.equal(await visible(lead), false, "already main");
	const chatter = await start("helper", "wA:p2");
	assert.equal(await visible(chatter), false, "beside another main");
	move(chatter, "wA:t2", "wA:p20");
	assert.equal(await visible(chatter), true, "the new tab has no main");
	move(chatter, "wA:t1");
	assert.equal(await visible(chatter), false, "back beside the main");
	await lead.stop();
	await world.quiet();
	assert.equal(await visible(chatter), true, "the main has left");
});

test("a chatter refused beside a main can promote on its new tab; the old main and its record stay put", async () => {
	const lead = await start("lead", "wA:p1");
	await lead.promote();
	const chatter = await start("helper", "wA:p2");
	assert.match(await chatter.promote(), /Tab work already has a main agent, lead/);
	move(chatter, "wA:t2", "wA:p20");
	assert.match(await chatter.promote(), /now the main agent of tab docs/);
	assert.deepEqual([main("wA:t1"), main("wA:t2")], [lead.id, chatter.id]);
	assert.deepEqual([lead.tokens.sb_role, chatter.tokens.sb_role], ["main", "main"]);
	const record = (a: Agent) => JSON.parse(readFileSync(recordPath(world.stateDir, a.file!), "utf8")) as RoleRecord;
	assert.equal(record(lead).tab, "wA:t1");
	const { tab, pane, terminal } = record(chatter);
	assert.deepEqual([tab, pane, terminal], ["wA:t2", "wA:p20", world.herdr.pane(chatter.pane).terminal_id]);
});

test("an empty source is no licence to replace the destination main; moving back reuses the original channel", async () => {
	const lead = await start("other", "wA:p1", "wA:t2");
	await lead.promote();
	const chatter = await start("helper", "wA:p2");
	move(chatter, "wA:t2");
	assert.match(await chatter.promote(), /Tab docs already has a main agent, other/);
	assert.deepEqual([main("wA:t1"), main("wA:t2"), chatter.tokens.sb_role], [undefined, lead.id, "member"]);
	await chatter.tool("call_peer", { to: "main", message: "checking docs" });
	assert.equal(world.broker.delivered.at(-1)?.to, lead.id);
	move(chatter, "wA:t1");
	assert.match(await chatter.promote(), /now the main agent of tab work/);
	assert.deepEqual([main("wA:t1"), main("wA:t2")], [chatter.id, lead.id]);
});

test("automatic promotion checks the train in the destination and claims only a vacant tab", async () => {
	const chatter = await start("helper", "wA:p1");
	Object.assign(world.herdr.addPane("wA:p2", "wA:t2").tokens, { sb_role: "train", sb_train: "acme/2026-11-06-m" });
	move(chatter, "wA:t2");
	await chatter.toolCall("subagent");
	assert.deepEqual([main("wA:t1"), main("wA:t2"), chatter.tokens.sb_role], [undefined, undefined, "member"]);
	assert.match(await chatter.promote(), /A train \(train 1106m\) runs in this tab/);
	world.herdr.addTab("wA:t3", "fresh");
	move(chatter, "wA:t3");
	await chatter.toolCall("subagent");
	assert.deepEqual([main("wA:t3"), chatter.tokens.sb_role], [chatter.id, "main"]);
});

test("a first todo after a move checks the new tab even if the first lookup failed", async () => {
	const lead = await start("lead", "wA:p1", "wA:t2");
	await lead.promote();
	const chatter = await start("helper", "wA:p2");
	move(chatter, "wA:t2", "wA:p3");
	const todo = () => chatter.fireChained("tool_result", { toolName: "todo", input: { action: "create" }, content: [], isError: false });
	world.broker.listErrors.push("List sessions timeout");
	assert.deepEqual((await todo()).content, []);
	assert.match(JSON.stringify((await todo()).content), /tab docs already has a main agent, lead/);
	assert.deepEqual([main("wA:t1"), main("wA:t2"), chatter.tokens.sb_role], [undefined, lead.id, "member"]);
});

test("a moved chatter cannot join a sub workspace or the head workspace, but can join another base", async () => {
	const chatter = await start("helper", "wA:p1"), destination = world.herdr.workspace("wB");
	move(chatter, "wB:t1", "wB:p3");
	destination.worktree = { is_linked_worktree: true };
	await assert.rejects(chatter.tool("boss_promote"), /sub workspace/);
	destination.worktree = undefined;
	destination.tokens.sb_head = "1";
	await assert.rejects(chatter.tool("boss_promote"), /head tower/);
	assert.equal(chatter.regs.has(channel("wB:t1")), false);
	delete destination.tokens.sb_head;
	assert.match(await chatter.promote(), /now the main agent of tab ops/);
	assert.deepEqual([main("wA:t1"), main("wB:t1")], [undefined, chatter.id]);
});

test("a move that cannot register never sends /boss to the source, and a later move can retry", async () => {
	const lead = await start("lead", "wA:p1");
	await lead.promote();
	const chatter = await start("helper", "wA:p2"), long = `wA:t${"9".repeat(21)}`;
	world.herdr.addTab(long, "long");
	move(chatter, long);
	await chatter.command();
	await world.quiet();
	assert.deepEqual([main("wA:t1"), chatter.tokens.sb_role], [lead.id, "member"]);
	assert.match(chatter.notices.at(-1)!.text, /too long for an intercom namespace/);
	move(chatter, "wA:t2");
	assert.match(await chatter.promote(), /now the main agent of tab docs/);
});

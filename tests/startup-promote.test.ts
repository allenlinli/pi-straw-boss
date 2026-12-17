import assert from "node:assert/strict";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { ARM_MESSAGE } from "../src/idlewake.ts";
import { ROTATE_MESSAGE } from "../src/rotatestart.ts";
import { ENTRY } from "../src/state.ts";
import { settle, World } from "./fakes.ts";

const pane = "wA:p1", source = "wA:t1", destination = "wA:t2";
const channel = (tab: string) => `straw-boss/tab/${Buffer.from(tab).toString("hex")}`;
const opened = { STRAW_BOSS_ROLE: "main" };

/** Fail the promotion read, not the join. No tower or guard can promote the chatter on the side. */
async function interrupted(t: TestContext, mode: "opened" | "restore" | "rotation" = "opened") {
	const restore = mode === "restore", rotation = mode === "rotation";
	const world = new World(), { herdr, broker } = world;
	t.after(() => world.stopAll());
	const file = join(world.stateDir, "main.jsonl");
	const here = herdr.addPane(pane, source);
	if (!rotation) here.tokens.sb_open_main = "1";
	if (restore) {
		Object.assign(here.tokens, { sb_opened_by: "tower", sb_open_duty: "standing" });
		const old = world.agent({ id: "old", pane, env: opened });
		old.file = file;
		await old.start();
		assert.equal(old.tokens.sb_role, "main");
		await old.stop();
		herdr.restart();
	}
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const run = herdr.runFor(pane);
	let armed = false, down = true;
	const a = world.agent({ id: "next", pane, env: mode === "opened" ? opened : {}, ui: true, deps: {
		couple: false, joinRetryMs: [7001], sleep: () => new Promise<void>(resolve => setImmediate(resolve)),
		run: async args => {
			if (armed && down && args[0] === "workspace" && args[1] === "list") {
				throw new Error("herdr workspace.list failed: timeout");
			}
			const answer = await run(args);
			if ((restore || rotation) && args.includes("sb_role=member")) armed = true;
			if (mode === "opened" && args.includes("sb_open_main")) broker.listErrors.push("List sessions timeout");
			return answer;
		},
	} });
	a.file = file;
	if (rotation) a.entries.push({ customType: ENTRY, data: { rotation: { from: "old", name: "old", file: "/old", pane, tab: source, at: Date.now(), prompt: "import the handoff" } } });
	await a.fire("session_start", rotation ? { reason: "new", previousSessionFile: "/old" } : { reason: "startup" });
	await settle();
	assert.equal(a.tokens.sb_role, "member");
	assert.equal(a.tokens.sb_open_main, undefined);
	assert.ok(a.notices.some(n => (restore || rotation ? /Herdr did not answer/ : /session list is slow/).test(n.text)), JSON.stringify(a.notices));
	const retry = async () => { down = false; t.mock.timers.tick(7001); await settle(); };
	return { a, here, world, herdr, broker, retry };
}

test("an opened main retries the failed session list after spending its token, on the tab it moved to", async t => {
	const { a, here, broker, retry } = await interrupted(t);
	broker.listErrors.push("List sessions timeout");
	await retry();
	assert.equal(a.tokens.sb_role, "member");
	here.tab_id = destination;
	await retry();
	assert.equal(a.tokens.sb_role, "main");
	assert.equal(broker.states.has(channel(source)), false);
	assert.equal(broker.states.get(channel(destination))?.revision, 1);
	assert.equal(a.entries.filter(e => (e.data as { openedPane?: string }).openedPane === pane).length, 1);
});

for (const reload of [false, true]) test(`rotation delivers once before ${reload ? "reload during an outage" : "retry on a different tab"}`, async t => {
	const { a, here, world, broker, retry } = await interrupted(t, "rotation");
	const messages = () => world.agents.flatMap(agent => agent.sent.filter(m => m.customType === ROTATE_MESSAGE));
	assert.equal(messages().length, 1);
	assert.match(messages()[0]!.content, /Do not direct work: call boss_promote and verify the role first\.\nimport the handoff$/);
	assert.equal(messages()[0]!.triggerTurn, true);
	if (reload) {
		await a.stop("reload");
		const next = world.agent({ id: a.id, pane, entries: a.entries });
		next.file = a.file;
		await next.fire("session_start", { reason: "reload" });
		await settle();
	} else {
		here.tab_id = destination;
		await retry();
		assert.equal(broker.states.get(channel(destination))?.revision, 1);
	}
	assert.equal(broker.states.has(channel(source)), false);
	assert.equal(messages().length, 1);
	assert.equal(a.entries.filter(e => e.customType === ENTRY && (e.data as { rotation?: unknown }).rotation === null).length, 1);
});

test("a restored standing main retries the workspace list, keeps its opener and rearms once", async t => {
	const { a, retry } = await interrupted(t, "restore");
	await retry();
	await retry();
	assert.deepEqual([a.tokens.sb_role, a.tokens.sb_opened_by], ["main", "tower"]);
	assert.equal(a.sent.filter(m => m.customType === ARM_MESSAGE).length, 1);
});

for (const occupant of ["main", "train"] as const) test(`retry respects the ${occupant} on the destination and never claims the source`, async t => {
	const { a, here, world, broker, herdr, retry } = await interrupted(t);
	here.tab_id = destination;
	if (occupant === "main") {
		const lead = world.agent({ id: "lead", pane: "wA:p2", tab: destination, deps: { sleep: () => new Promise<void>(resolve => setImmediate(resolve)) } });
		await lead.fire("session_start", { reason: "startup" });
		await settle();
		assert.match(await lead.promote(), /now the main agent/);
	} else Object.assign(herdr.addPane("wA:p2", destination).tokens, { sb_role: "train", sb_train: "acme/2026-11-06-m" });
	await retry();
	assert.ok(a.notices.some(n => (occupant === "main" ? /already has a main agent/ : /A train/).test(n.text)), JSON.stringify(a.notices));
	here.tab_id = source;
	await retry();
	assert.equal(a.tokens.sb_role, "member");
	assert.equal(broker.states.has(channel(source)), false);
	assert.equal(broker.states.get(channel(destination))?.revision, occupant === "main" ? 1 : undefined);
});

test("a definitive workspace refusal ends the retry even if the pane moves back later", async t => {
	const { a, here, herdr, broker, retry } = await interrupted(t);
	herdr.workspace("wB").worktree = { is_linked_worktree: true };
	Object.assign(here, { tab_id: "wB:t1", workspace_id: "wB" });
	await retry();
	assert.ok(a.notices.some(n => /a sub workspace/.test(n.text)));
	Object.assign(here, { tab_id: source, workspace_id: "wA" });
	await retry();
	assert.equal(broker.states.size, 0);
});

test("shutdown cancels a pending startup promotion", async t => {
	const { a, broker, retry } = await interrupted(t);
	await a.stop();
	const before = broker.lists;
	await retry();
	assert.equal(broker.lists, before);
	assert.equal(broker.states.size, 0);
});

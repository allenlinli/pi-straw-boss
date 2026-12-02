import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { bodyOf, fieldsOf, stamp } from "../src/header.ts";
import type { Session } from "../src/herdr.ts";
import { callControl } from "../src/server/socket.ts";
import { sendOf } from "../src/server/towerdirect.ts";
import { deliveryId } from "../src/server/towerseen.ts";
import { readQueue } from "../src/server/towerstore.ts";
import { readRun } from "../src/server/towerrunstore.ts";
import { topicsDir, writeTopic } from "../src/topic.ts";
import { type Running, until } from "./server-world.ts";
import { TowerWorld } from "./tower-world.ts";

// Tower direct, the route (docs/specs/2026-12-02-tower-direct.md §4, Phase 2): a `call_tower` why=route whose route exactly one live main's topic covers goes to that main by code, under the tower identity, stamped with its
// sender (`fwd-from`), which the main owes the result; zero or several covering mains, a net that cannot be read, or a hand-off that fails wake the tower with the full text and sb's note on one event.
// `towerRuns.direct: false` turns it off.

let world: TowerWorld;
beforeEach(() => {
	world = new TowerWorld();
	world.setFlag(true);
	world.runTimers = { hold: 300 };
});
afterEach(() => world.close());

type Reply = Record<string, unknown> & { ok: boolean; error?: string };
const ask = (r: Running, cmd: Record<string, unknown>) => callControl(r.handle.endpoint, world.record()!.secret, cmd as { cmd: string }).then((x) => x.reply as Reply);
const tower = () => world.client("sb-tower-wa")!;
const tower0 = { name: "tower", id: "sb-tower-wa", role: "tower" as const, workspace: "Alpha" };
const setup = async () => {
	const s = await world.start();
	await s.handle.ready;
	await ask(s, { cmd: "ensure-tower", workspace: "wA" });
	return s;
};
const main = (id: string, name: string, pane: string, tab: string, ws = { id: "wA", label: "Alpha" }): Session => {
	world.herdr.addPane(pane, tab).tokens = { sb_role: "main" };
	const s = { id, name, herdrLocation: { status: "idle", workspace: ws, tab: { id: tab, label: name }, paneId: pane } };
	world.sessions.push(s);
	return s;
};
const topic = (session: string, name: string, repos: string[]) => writeTopic(topicsDir(world.stateDir), { v: 1, session, name, scope: `${name} work`, repos, by: "tower", at: Date.now() });
/** A route call as call_tower writes it: why=route, and the repository in route=. */
const route = (from: Session, id: string, repo: string, text: string) => ({ id, content: { text: stamp({ from: { name: from.name!, id: from.id, role: "main", workspace: "Alpha" }, kind: "call_tower", scope: "tower", to: [tower0], reply: true, why: "route", route: repo }, text) } });
const logLines = (event: string) => { try { return readFileSync(join(world.stateDir, "server.log"), "utf8").split("\n").filter((l) => l.includes(` ${event} `)); } catch { return []; } };
const sentTo = (id: string) => tower().sent.filter((m) => m.to === id);
const runs = () => [...world.pis.keys()].filter((k) => /^[0-9a-f]{16}$/.test(k));
const derived = (id: string) => createHash("sha256").update(id).digest("hex").slice(0, 16);
const WORK = "fix ttt's claim race; the boss: 「ttt 交給 ttt main」";
/** The sender, and two mains whose topics cover `ttt` (or one, with `one`). */
const cast = (one = false) => {
	const sb = main("main-sb", "sb main", "wA:p1", "wA:t1"), ttt = main("main-ttt", "ttt main", "wA:p2", "wA:t2");
	topic(sb.id, "sb tower and releases", ["pi-straw-boss"]);
	topic(ttt.id, "ttt fixes", ["ttt", "pi-team-work"]);
	if (!one) topic(main("main-ttt2", "ttt main 2", "wA:p3", "wA:t3").id, "ttt claims", ["ttt"]);
	return { sb, ttt };
};
/** The run the event woke, claimed, with the event it took. */
const takeRun = async (s: Running) => {
	await until(() => runs().length >= 1, "a run to start", 3000);
	const id = runs()[0]!, pi = world.pis.get(id)!;
	await until(() => readRun(world.slot, "wA", id)?.pid, "the run's pid to be recorded");
	const got = await ask(s, { cmd: "claim", runId: id, pane: pi.pane, pid: pi.pid, started: `T-${pi.pid}` });
	const event = (await ask(s, { cmd: "run-poll", token: got.token, idle: true })).event as { id: string; text: string };
	await ask(s, { cmd: "run-taken", token: got.token, id: event.id });
	return { token: got.token, event, tool: (tool: string, args: Record<string, unknown>) => ask(s, { cmd: "run-tool", token: got.token, tool, args }) };
};

test("a run forwards a route event with tower_reply forward: the sender's text as it came, stamped with its sender, reply expected, under the delivery key of the event; tower_send forwards no route", async () => {
	const s = await setup();
	const { sb } = cast();
	tower().incoming(sb, route(sb, "r1", "ttt", WORK));
	const run = await takeRun(s);
	assert.match(run.event.text, /Mains of this workspace whose topic covers it: ttt main .*ttt main 2/);
	assert.match(String((await run.tool("tower_send", { message: "x", forward: run.event.id })).error), /is a route call: hand its work to the one main that takes it with tower_reply/);
	const done = await run.tool("tower_reply", { to: "main-ttt", message: "ignored", forward: run.event.id });
	assert.equal(done.ok, true, JSON.stringify(done));
	const got = sentTo("main-ttt").at(-1)!, f = fieldsOf(got.text)!;
	assert.deepEqual([f.kind, f.role, f.fwd, f["fwd-from"], f.reply], ["tower_reply", "tower", run.event.id, "main-sb", "expected"]);
	assert.equal(bodyOf(got.text), WORK);
	const key = readQueue(world.slot, "wA", true).find((e) => e.id === run.event.id)?.dlv ?? run.event.id;
	assert.equal(f.dlv, deliveryId(key, sendOf("tower_reply", "main-ttt", WORK, { reply: true })));
	const { readExpects } = await import("../src/server/towerrunstore.ts");
	assert.deepEqual(readExpects(world.slot, "wA", Date.now()).map((e) => e.to), [], "the result goes to the sender, so the tower waits for no answer");
});

import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { ASK_ROWS_EVENT } from "../src/asktypes.ts";
import { leadSessions } from "../src/lead.ts";
import { owedOf } from "../src/owed.ts";
import { newDispatch, pendingOffer, withOffer } from "../src/pool/dispatch.ts";
import { claimFile, claimItem, poolKey, postItem, postItemOnce, readItem } from "../src/pool/store.ts";
import { snapshotOfBranch } from "../src/todo.ts";
import { Factory, duty, entry, ready, text } from "./factory-world.ts";
import { type Agent, until } from "./fakes.ts";

let w: Factory;
beforeEach(() => { w = new Factory(); });
afterEach(() => w.stopAll());
const branch = (a: Agent) => [...a.entries.map(e => ({ ...e, type: "custom" })), ...a.transcript];
const todos = (a: Agent) => (snapshotOfBranch(branch(a)) as { tasks: typeof ready[] }).tasks;
const peer = (a: Agent) => a.tool("call_peer", { to: "lead", message: "next?" });
const seat = () => [...leadSessions(w.stateDir)];
const packets = () => {
	const dir = join(w.stateDir, "factory-exits");
	return existsSync(dir) ? readdirSync(dir).filter(s => /^[a-f0-9-]+\.json$/.test(s)).map(f => JSON.parse(readFileSync(join(dir, f), "utf8")) as { move?: string; to?: string; note: string }) : [];
};
function ledger(lead: Agent, main: Agent, afterMove?: () => void) {
	const moved: string[] = [];
	lead.on("todo:move", data => {
		const r = data as { sessionId: string; to: string; ids: number[]; expected: unknown; out?: unknown };
		assert.equal(r.to, main.id); assert.equal(r.sessionId, lead.id); assert.deepEqual(r.expected, todos(lead));
		const movePath = join(w.stateDir, "lead-move.json"), tasks = todos(lead);
		writeFileSync(movePath, JSON.stringify(tasks.filter(t => r.ids.includes(t.id))));
		lead.entries.push(entry(tasks.map(t => r.ids.includes(t.id) ? { ...t, status: "deleted", moved: { to: r.to } } : t)));
		moved.push(movePath); afterMove?.(); r.out = Promise.resolve({ ok: true, movePath });
	});
	main.on("todo:import", data => {
		const r = data as { sessionId: string; path: string; append: boolean; out?: unknown };
		assert.equal(r.sessionId, main.id); assert.equal(r.append, true);
		const tasks = JSON.parse(readFileSync(r.path, "utf8")) as typeof ready[];
		const start = todos(main).length + 1, add = tasks.map((t, i) => ({ ...t, id: start + i }));
		main.entries.push(entry([...todos(main), ...add])); r.out = Promise.resolve({ ok: true, ids: add.map(t => t.id) });
	});
	return moved;
}
test("one ordinary coordinator takes the open todos, claims, offers, replies, pending boss decisions and note; peers can find it but it has no seat", async () => {
	const { lead, main } = await w.pair([{ ...ready, subject: "mine" }], [ready, { ...ready, id: 2, status: "completed" }]);
	const other = await w.tab("other", 3, "coordinator", [{ ...ready, subject: "theirs" }]);
	lead.transcript.push({ type: "custom_message", customType: "intercom_message", details: { from: { id: "sender" }, message: { id: "msg", expectsReply: true, timestamp: w.now, content: { text: "ETA?" } } } });
	lead.on(ASK_ROWS_EVENT, p => Object.assign(p as object, { rows: { session: lead.id, rows: [{ mine: true, id: "W1", subject: "publish?" }, { mine: false, id: "W2", subject: "unrelated" }] } }));
	const { key, project } = poolKey(lead.cwd!);
	const post = postItem(w.stateDir, { by: "session:lead", now: w.now, project, task: { subject: "pending" } });
	const directed = postItem(w.stateDir, { by: "session:lead", now: w.now, project, task: { subject: "placed" }, for: { session: other.id, until: w.now + 60_000 } });
	const item = postItem(w.stateDir, { by: "boss", now: w.now, project, task: { subject: "held" } });
	assert.ok("item" in claimItem(w.stateDir, key, item.id, { by: lead.id, now: w.now }));
	const dispatch = newDispatch({ event: "e", requester: { id: "sender" }, tower: "tower-wA", body: "next", now: w.now, cwd: project, project, uid: "t_abcdefghij" });
	postItemOnce(w.stateDir, withOffer(dispatch, { to: lead.id, at: w.now, by: "run", dlv: "d1", tower: "tower-wA" }));
	const moved = ledger(lead, main);
	const reply = text(await duty(lead, { to: main.id, reason: "the others are testing" }));
	assert.match(reply, /handed.*main/i); assert.match(reply, /candidates.*other/i);
	assert.equal(moved.length, 1); assert.deepEqual(todos(lead).map(t => t.status), ["deleted", "completed"]);
	assert.deepEqual(todos(main).map(t => t.subject), ["mine", "one"]); assert.equal(todos(other)[0]!.subject, "theirs");
	assert.deepEqual(owedOf(branch(lead), lead.id, w.now), []);
	assert.deepEqual(owedOf(branch(main), main.id, w.now).map(o => o.id), ["msg"]);
	assert.equal(readItem(w.stateDir, key, item.id)?.claim?.by, main.id);
	assert.equal(JSON.parse(readFileSync(claimFile(w.stateDir, key, item.id, 1), "utf8")).to, main.id, "an unimported claim remains importable by its new holder");
	assert.equal(readItem(w.stateDir, key, post.id)?.for?.session, main.id);
	assert.equal(readItem(w.stateDir, key, directed.id)?.for?.session, other.id);
	assert.equal(pendingOffer(readItem(w.stateDir, key, dispatch.id)!.dispatch!)?.to, main.id);
	const notice = main.sent.find(m => m.customType === "straw-boss-factory")!.content;
	for (const phrase of ["publish?", "the others are testing", "ETA?", "other", item.id, dispatch.id]) assert.ok(notice.includes(phrase), phrase);
	assert.doesNotMatch(notice, /unrelated/); assert.deepEqual(seat(), []);
	assert.equal(w.herdr.pane(main.pane).tokens.sb_duty, "coordinator");
	await assert.rejects(peer(other), /no lead.*main.*call_tower/);
});
test("nothing held: no move or new work required, no tower escalation", async () => {
	const { lead, main } = await w.pair();
	const reply = text(await duty(lead));
	assert.match(reply, /nothing held/i); assert.match(reply, /candidates.*main/i);
	assert.deepEqual(seat(), []); assert.equal(todos(main).length, 0);
	assert.ok(!w.broker.delivered.some(m => m.message.includes("factory closed")));
});
test("only a local coordinator of the same project can receive, never a second standing main", async () => {
	const { lead, main } = await w.pair([], [ready]); const moved = ledger(lead, main);
	await w.tab("elsewhere", 3, "coordinator", [], "elsewhere"); await w.tab("standing", 4, "standing");
	for (const to of ["elsewhere", "standing", "missing"]) await assert.rejects(duty(lead, { to }), /coordinator.*project/i);
	assert.deepEqual(moved, []); assert.deepEqual(seat(), [lead.id]);
});
test("receiver vanishes after the ledger commits: keep the move file and tell the tower which single destination can recover it", async () => {
	const { lead, main } = await w.pair([], [ready]);
	const moved = ledger(lead, main, () => w.broker.disconnect(main));
	const result = text(await duty(lead, { to: main.id }));
	assert.equal(moved.length, 1); assert.match(result, /tower.*recover/i);
	assert.equal(packets()[0]?.move, moved[0]); assert.equal(packets()[0]?.to, main.id);
	assert.match(readFileSync(moved[0]!, "utf8"), /one/);
	assert.ok(w.broker.delivered.some(m => m.to === "tower-wA" && m.message.includes(moved[0]!) && /main/.test(m.message)));
});
test("forced close is never held: tower receives a durable recovery note with candidates and open work", async () => {
	const { lead } = await w.pair([], [ready]);
	await lead.command("close");
	await until(() => !w.broker.sessions.has(lead.id), "forced quit");
	assert.deepEqual(seat(), []); assert.ok(packets().length);
	assert.ok(w.broker.delivered.some(m => m.to === "tower-wA" && /one coordinator/i.test(m.message) && m.message.includes("#1") && m.message.includes("main")));
});
test("the integrator and releaser get one line that does not start a turn", async () => {
	const { lead, main } = await w.pair();
	const peers = [await w.tab("integ", 3, "integrator"), await w.tab("release", 4, "releaser")];
	await duty(lead, { to: main.id });
	for (const peer of peers) {
		const notes = peer.sent.filter(m => m.customType === "straw-boss-factory");
		assert.equal(notes.length, 1); assert.equal(notes[0]?.triggerTurn, false);
		assert.match(notes[0]!.content, /no lead.*main/);
	}
});
test("with no main named the tower receives the remaining work, not a fabricated move", async () => {
	const { lead, main } = await w.pair([], [ready]);
	const result = text(await duty(lead));
	assert.match(result, /Tower notified.*#1.*Candidates.*main/);
	assert.equal(todos(lead)[0]?.status, "pending"); assert.deepEqual(todos(main), []);
	assert.equal(packets()[0]?.to, undefined); assert.deepEqual(seat(), []);
});
test("normal shutdown for a restart is not a factory exit", async () => {
	const { lead } = await w.pair([], [ready]);
	await lead.stop();
	assert.deepEqual(packets(), []); assert.equal(todos(lead)[0]!.status, "pending");
});

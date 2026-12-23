import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { ASK_ROWS_EVENT } from "../src/asktypes.ts";
import { leadSessions } from "../src/lead.ts";
import { owedOf } from "../src/owed.ts";
import { newDispatch, pendingOffer, withOffer } from "../src/pool/dispatch.ts";
import { claimFile, claimItem, poolKey, postItem, postItemOnce, readItem } from "../src/pool/store.ts";
import { snapshotOfBranch } from "../src/todo.ts";
import { Factory, duty, ready, text } from "./factory-world.ts";
import { type Agent, settle, until } from "./fakes.ts";
import { attachLedger, type Task } from "./ledger-fake.ts";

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
// Exercise the same guards, crossing-edge checks, tombstones and duplicate receipts as a tool move.
function connect(a: Agent, tasks: Task[]) {
	const ledger = attachLedger(a, join(w.stateDir, "moves"));
	Object.assign(ledger.state, { tasks, nextId: tasks.length + 1 });
	return ledger;
}
function source(lead: Agent, tasks: Task[], afterMove?: () => unknown) {
	const moved: string[] = [];
	connect(lead, tasks);
	lead.on("todo:move", data => {
		const r = data as { sessionId: string; to: string; ids: number[]; expected: unknown; out?: unknown };
		assert.equal(r.sessionId, lead.id); assert.deepEqual(r.expected, todos(lead));
		r.out = lead.tool("todo", { action: "move", ids: r.ids, to: r.to }).then(async reply => {
			const { error, movePath } = reply.details as { error?: string; movePath: string };
			if (error) return { ok: false, refusal: error };
			moved.push(movePath); await afterMove?.(); return { ok: true, movePath };
		});
	});
	return moved;
}
function receiver(main: Agent) {
	const target = connect(main, todos(main) as Task[]);
	main.on("todo:import", data => {
		const r = data as { sessionId: string; path: string; append: boolean; out?: unknown };
		assert.equal(r.sessionId, main.id); assert.equal(r.append, true);
		r.out = main.tool("todo", { action: "import", path: r.path, append: true }).then(reply => {
			const { error } = reply.details as { error?: string };
			return error ? { ok: false, refusal: error } : { ok: true, ids: target.state.tasks.map(t => t.id) };
		});
	});
}
function ledger(lead: Agent, main: Agent, afterMove?: () => unknown) {
	receiver(main);
	return source(lead, todos(lead) as Task[], afterMove);
}
test("the move carries both ends of dependency edges but not unrelated completed tasks", async () => {
	const tasks = [{ ...ready, status: "completed" }, { ...ready, id: 2, blockedBy: [1] }, { ...ready, id: 3, status: "completed", blockedBy: [2] }, { ...ready, id: 4, status: "completed" }];
	const { lead, main } = await w.pair([], tasks);
	ledger(lead, main);
	assert.match(text(await duty(lead, { to: main.id })), /Handed to main/);
	assert.deepEqual(todos(main).map(t => t.status), ["completed", "pending", "completed"]);
	assert.deepEqual(todos(lead).map(t => t.status), ["deleted", "deleted", "deleted", "completed"]);
});
for (const tamper of [false, true]) test(`urgent work needs the exact factory move, tampered: ${tamper}`, async () => {
	const { lead, main } = await w.pair([], [{ ...ready, uid: "t_aaaaaaaaaa", metadata: { priority: "urgent" } }]);
	const moved = ledger(lead, main, () => {
		if (!tamper) return;
		const file = moved[0]!;
		writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), from: "not-the-lead" }));
	});
	const result = text(await duty(lead, { to: main.id }));
	assert.match(result, tamper ? /priority|invalid move/i : /Handed to main/);
	assert.equal(todos(main).length, tamper ? 0 : 1);
});
async function interrupted() {
	const { lead, main } = await w.pair([], [ready]);
	const moved = ledger(lead, main, () => new Promise(() => {}));
	void duty(lead, { to: main.id }).catch(() => {});
	await until(() => moved.length > 0, "ledger committed");
	const tasks = todos(lead) as Task[];
	await lead.stop("reload");
	const again = w.agent({ id: lead.id, name: lead.id, pane: lead.pane, ui: true, entries: lead.entries, deps: { now: () => w.now, cwd: () => lead.cwd!, idleLook: () => () => {} } });
	again.cwd = lead.cwd; again.file = lead.file;
	const retried = source(again, tasks);
	return { again, main, retried, moved };
}
test("an unaccepted move pins a restart's retry to the original receiver", async () => {
	const { again, main, retried, moved } = await interrupted();
	const channel = main.regs.get("straw-boss/factory")!;
	main.regs.delete("straw-boss/factory");
	await again.start(); await again.promote(); await settle();
	assert.deepEqual(seat(), [again.id]);
	await w.tab("other", 3);
	await assert.rejects(duty(again, { to: "other" }), /only.*main/i);
	main.regs.set("straw-boss/factory", channel);
	assert.match(text(await duty(again, { to: main.id })), /Handed to main/);
	assert.deepEqual(retried, moved); assert.deepEqual(todos(main).map(t => t.subject), ["one"]);
	assert.equal(main.sent.filter(m => m.customType === "straw-boss-factory").length, 1);
	assert.deepEqual(packets(), []);
});
test("a lead that died after the receipt settles that batch without a second delivery", async () => {
	const { again, main } = await interrupted();
	const dir = join(w.stateDir, "factory-exits"), file = join(dir, readdirSync(dir)[0]!);
	writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), accepted: true }));
	await again.start(); await again.promote(); await settle();
	assert.match(text(await duty(again)), /Nothing held/);
	assert.deepEqual(packets(), []); assert.deepEqual(seat(), []);
	assert.equal(main.sent.filter(m => m.customType === "straw-boss-factory").length, 0);
	assert.ok(!w.broker.delivered.some(m => m.to === "tower-wA" && /Recover from/.test(m.message)));
});
test("a failed retry tells the tower what the lead took on after the restart", async () => {
	const { again, main } = await interrupted();
	main.regs.delete("straw-boss/factory");
	await again.start(); await again.promote(); await settle();
	await again.tool("todo", { action: "create", subject: "new work" });
	assert.match(text(await duty(again, { to: main.id })), /Also held since the restart.*new work/);
	assert.ok(w.broker.delivered.some(m => m.to === "tower-wA" && /Also held since the restart.*new work/.test(m.message)));
});
for (const destination of ["other", "tower"]) test(`recovered work cannot pin a later exit to a vanished receiver: ${destination}`, async () => {
	const { again, main, retried, moved } = await interrupted();
	await again.start(); await again.promote(); await settle();
	await until(() => again.notices.some(n => /Interrupted handoff: Handed/.test(n.text)), "receipt");
	assert.deepEqual(retried, moved); assert.deepEqual(todos(main).map(t => t.subject), ["one"]);
	assert.deepEqual(packets(), []); assert.deepEqual(seat(), [again.id]);
	await main.stop("quit");
	await again.tool("todo", { action: "create", subject: "new work" });
	const other = await w.tab("other", 3); receiver(other);
	if (destination === "other") {
		assert.match(text(await duty(again, { to: other.id })), /Handed to other/);
		assert.deepEqual(todos(other).map(t => t.subject), ["new work"]);
	} else {
		assert.match(text(await duty(again)), /Tower notified.*new work/);
		assert.equal(packets()[0]?.to, undefined);
	}
	assert.deepEqual(seat(), []);
});
test("a torn packet from another session does not prevent stepping down", async () => {
	const { lead, main } = await w.pair([], [ready]); ledger(lead, main);
	const dir = join(w.stateDir, "factory-exits"); mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.json"), "{");
	assert.match(text(await duty(lead, { to: main.id })), /Handed to main/);
});
test("/boss releaser also reports the seat's remaining work to the tower", async () => {
	const { lead } = await w.pair([], [ready]);
	await lead.command("releaser");
	assert.deepEqual(seat(), []); assert.equal(packets().length, 1);
	assert.ok(w.broker.delivered.some(m => m.to === "tower-wA" && m.message.includes("#1 one")));
});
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
test("a later seat supersedes the old receiver", async () => {
	const { lead, main } = await w.pair();
	await duty(lead, { to: main.id });
	await assert.rejects(peer(main), /no lead\. main took the remaining work\. Use call_tower/);
	writeFileSync(join(w.stateDir, "leads", "acme", "seat.json"), JSON.stringify({ at: w.now + 1 }));
	await assert.rejects(peer(main), /no lead\. Use call_tower/);
});
for (const accepted of [false, true]) test(`take refuses ${accepted ? "a duplicate receipt" : "a non-lead"}`, async () => {
	const { lead, main } = await w.pair();
	const key = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", from = accepted ? lead.id : "other";
	const dir = join(w.stateDir, "factory-exits"); mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, `${key}.json`), JSON.stringify({ project: "acme", from, to: main.id, ids: [], replies: [], note: "test", accepted }));
	main.regs.get("straw-boss/factory")!.onEvent({ type: "message", fromSessionId: from, payload: { version: 1, id: "take", op: "factory-take", to: main.id, key } });
	const answer = () => w.broker.published.find(m => (m.payload as { id?: string }).id === "take");
	await until(() => !!answer(), "refusal");
	assert.equal((answer()!.payload as { accepted: boolean }).accepted, false);
	assert.ok(!main.sent.some(m => m.customType === "straw-boss-factory"));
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

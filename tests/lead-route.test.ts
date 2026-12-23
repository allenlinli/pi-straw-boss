import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { join } from "node:path";
import { clearHeir, writeHeir } from "../src/carry.ts";
import { leadOf } from "../src/lead.ts";
import { current } from "../src/pool/fence.ts";
import { newDispatch, OFFER_MS, pendingOffer, withOffer } from "../src/pool/dispatch.ts";
import { newUid, poolKey, postItemOnce, readItem } from "../src/pool/store.ts";
import { mirrorCopy } from "../src/pool/waitstore.ts";
import { dispatchLook } from "../src/server/dispatch.ts";
import { topicsDir, writeTopic } from "../src/topic.ts";
import { World } from "./fakes.ts";
import { repos } from "./topic-fixture.ts";

let world: World;
beforeEach(() => { world = new World(); });
afterEach(() => world.stopAll());

async function rig() {
	const r = repos(), state = world.stateDir, key = poolKey(r.sb).key;
	let now = Date.now();
	const tab = async (id: string, n: number, lead = false) => {
		if (n > 2) world.herdr.addTab(`wA:t${n}`, id);
		const pane = `wA:p${n}`, a = world.agent({ id, pane, tab: `wA:t${n}`, deps: { cwd: () => r.sb, now: () => now },
			entries: lead ? [{ customType: "straw-boss", data: { duty: "standing", dutyAt: 7, lead: { project: "pi-straw-boss", at: 7 } } }] : [] });
		world.herdr.pane(pane).cwd = a.cwd = r.sb;
		await a.start(); await a.promote();
		return a;
	};
	const main = await tab("main-1", 1), lead = await tab("lead-2", 2, true), other = await tab("other-3", 3), last = await tab("last-4", 4);
	await world.quiet();
	assert.equal(leadOf(state, "pi-straw-boss", [{ id: lead.id, herdrLocation: { paneId: lead.pane } }] as never, world.herdr.panes as never)?.session.id, lead.id);
	const original = newDispatch({ event: "original", requester: { id: "api", name: "API" }, tower: "tower", body: "Port it\ncheck: only parser", boss: { relayed: "H7" }, cwd: r.sb, project: r.sb, now, uid: newUid() });
	const { id } = original;
	postItemOnce(state, withOffer(original, { to: main.id, at: now, by: "run", dlv: "original", tower: "tower" }));
	const item = () => readItem(state, key, id)!;
	const offer = (a: typeof main, to: typeof main) => a.tool("pool", { action: "offer", item: id, for: to.id });
	const take = async (a: typeof main) => { await a.tool("pool", { action: "claim", item: id }); assert.equal(item().claim?.by, a.id); };
	const live = new Set([main.id, lead.id, other.id, last.id]), sent: string[] = [], notices: string[] = [];
	const look = (send = async () => true) => dispatchLook({ stateDir: state, now: () => now, live: () => live, log() {}, note: async () => true,
		offer: async (to, body, item) => { sent.push(to); assert.equal(item, id); assert.ok(body.endsWith(original.dispatch.body)); return send(); },
		towerWorkspace: t => t, tellTower: async (ws, text) => { assert.equal(ws, "tower"); notices.push(text); return true; } });
	await take(main);
	return { state, key, r, main, lead, other, last, original, id, item, take, offer, look, live, sent, notices, step: (t: number) => { now += t; } };
}

for (const wait of ["until", "waitsOn"]) test(`a holder cannot offer on while ${wait} blocks the item; its claim and round stay put`, async () => {
	const w = await rig(), it = w.item();
	const metadata = wait === "until" ? { until: new Date(Date.now() + 3 * 3600_000).toISOString() } : { waitsOn: "ticket:EX-4" };
	mirrorCopy(w.state, w.key, it, { ...it.task, metadata: { ...it.task.metadata, ...metadata } }, Date.now());
	const before = w.item();
	await assert.rejects(w.offer(w.main, w.other), /still waiting/);
	assert.deepEqual(w.item(), before);
	await w.look(); w.step(OFFER_MS); await w.look();
	assert.deepEqual([w.sent, w.notices], [[], []]);
});

test("each round records its own acceptance, even when the new holder accepts after the timeout", async () => {
	const w = await rig();
	await w.look();
	const first = w.item().dispatch!.noted!.outcome!;
	await w.offer(w.main, w.other); await w.look();
	w.step(OFFER_MS); await w.look();
	assert.equal(w.notices.length, 1);
	await w.take(w.other); await w.look();
	assert.equal(w.item().dispatch!.noted!.outcome, first + OFFER_MS);
});

test("a holder can offer on even before the acceptance look; the lead uses the same call, nobody can circle or start round four", async () => {
	const w = await rig();
	await w.offer(w.main, w.lead);
	assert.equal(w.item().dispatch!.round, 2);
	assert.equal(current(w.state, w.item(), { item: w.id, key: w.key, claim: 1 }, w.main.id), false);
	await w.look(); await w.look();
	assert.deepEqual(w.sent, [w.lead.id]);
	assert.deepEqual(w.notices, []);
	await w.take(w.lead);
	await w.look();
	await assert.rejects(w.offer(w.lead, w.main), /lineage|already held/);
	await assert.rejects(w.offer(w.other, w.last), /not yours/);
	assert.equal(w.item().claim?.by, w.lead.id);
	await w.offer(w.lead, w.other);
	await w.look(); await w.take(w.other);
	const it = w.item();
	assert.deepEqual([it.dispatch!.round, it.dispatch!.boss, it.dispatch!.requester, it.task.anchor, it.task.description], [3, { relayed: "H7" }, w.original.dispatch.requester, "only parser", w.original.task.description]);
	assert.deepEqual(it.dispatch!.offers.map(o => o.to), [w.main.id, w.lead.id, w.other.id]);
	await assert.rejects(w.offer(w.other, w.last), /round 3|three rounds/);
	assert.equal(w.item().claim?.by, w.other.id);
	await w.other.tool("pool", { action: "return", item: w.id, why: "still blocked" });
	await w.look();
	assert.match(w.notices[0]!, /held for the boss/);
});

test("the offering main can die before delivery; the server still offers once and returns silence to the placing tower at 15 minutes", async () => {
	const w = await rig();
	await w.offer(w.main, w.other);
	w.live.delete(w.main.id); await w.main.stop();
	await w.look(); w.step(OFFER_MS - 1); await w.look();
	assert.deepEqual(w.notices, []);
	assert.deepEqual(w.sent, [w.other.id]);
	w.step(1); await w.look(); await w.look();
	assert.equal(w.notices.length, 1);
	assert.match(w.notices[0]!, /dispatch_returned: .*did not answer/);
});

test("a successor passing on the holder's claim remains a former holder after the handover mark is gone", async () => {
	const w = await rig();
	writeHeir(w.state, w.main.id, w.lead.id, Date.now());
	await w.offer(w.lead, w.other);
	clearHeir(w.state, w.main.id);
	await w.look(); await w.take(w.other);
	await assert.rejects(w.offer(w.other, w.lead), /lineage/);
	assert.equal(w.item().claim?.by, w.other.id);
});

test("when the target rotates before delivery, its live successor receives the offer and can take it", async () => {
	const w = await rig();
	await w.offer(w.main, w.other);
	writeHeir(w.state, w.other.id, w.last.id, Date.now());
	w.live.delete(w.other.id);
	await w.look();
	assert.deepEqual(w.sent, [w.last.id]);
	await w.take(w.last);
	await w.look();
	assert.equal(w.item().dispatch!.offers.at(-1)?.outcome, "accepted");
});

test("failed delivery goes to the tower, never back to the old holder or the generic pool", async () => {
	const w = await rig();
	await w.offer(w.main, w.other);
	await w.look(async () => false); await w.look();
	assert.deepEqual(w.sent, [w.other.id]);
	assert.match(w.notices[0]!, /dispatch_returned: .*delivery/);
	assert.doesNotMatch(w.notices[0]!, /declined/, "a delivery error is not the receiver's decision");
	assert.equal(pendingOffer(w.item().dispatch!), undefined);
	assert.equal(w.item().state, "open");
});

test("a receiver claiming and offering on while the first send is in flight keeps the new offer", async () => {
	const w = await rig();
	await w.offer(w.main, w.lead);
	await w.look(async () => { await w.take(w.lead); await w.offer(w.lead, w.other); return true; });
	assert.equal(w.item().for?.session, w.other.id);
	await w.look();
	assert.deepEqual(w.sent, [w.lead.id, w.other.id]);
});

test("a previous holder's successor, an ally, an integrator and a wrong topic all leave ownership intact", async () => {
	const w = await rig();
	await w.offer(w.main, w.lead); await w.look(); await w.take(w.lead);
	writeHeir(w.state, w.main.id, w.last.id, Date.now());
	await assert.rejects(w.offer(w.lead, w.last), /lineage/);
	const p = world.herdr.pane(w.other.pane);
	p.tokens.sb_opened_by = "link:x";
	await assert.rejects(w.offer(w.lead, w.other), /teammate/);
	delete p.tokens.sb_opened_by;
	p.tokens.sb_duty = "integrator";
	await assert.rejects(w.offer(w.lead, w.other), /coordinator or standing/);
	p.tokens.sb_duty = "coordinator";
	writeTopic(topicsDir(w.state), { v: 1, session: w.other.id, repos: [join(w.r.sb, "src")], name: "one", scope: "one", by: "tower", at: Date.now() });
	await assert.rejects(w.offer(w.lead, w.other), /topic/);
	assert.equal(w.item().claim?.by, w.lead.id);
});

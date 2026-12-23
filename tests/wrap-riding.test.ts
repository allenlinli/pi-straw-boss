import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { AUTO_FILE, seal } from "../src/autostate.ts";
import type { MainFacts } from "../src/capacity.ts";
import { newDispatch, withOffer, withOutcome } from "../src/pool/dispatch.ts";
import { claimItem, poolKey, postItem, postItemOnce, readItem, updateItem } from "../src/pool/store.ts";
import { CarBook } from "../src/server/carbook.ts";
import { createPoolWatch, type PoolWatchDeps } from "../src/server/poolwatch.ts";
import { emptyCar } from "../src/train/cars.ts";
import { until, World } from "./fakes.ts";
import { attachLedger } from "./ledger-fake.ts";
import { repos } from "./topic-fixture.ts";

// docs/specs/2026-12-23-car-settle.md: a main whose last work was a car wraps at the receipt. Its pool item is nobody's from then on but the train's, so the server alone brings it up again, and only from what the claim says: a wrap leaves
// neither a role record nor a close-out. A real `boss_wrap` and quit here, then the server's look.

let world = new World();
afterEach(async () => { await world.stopAll(); world = new World(); });
const MIN = 60_000, HEAD = "a".repeat(40), by = { session: "integ", name: "integ", role: "main" as const };

async function wrapped(kind: "posted" | "dispatched", busy = false) {
	const r = repos(), dir = world.stateDir, key = poolKey(r.sb).key, now = Date.now();
	await world.tower("tower-wA", "wA:t9", "wA:p9").start();
	const m = world.agent({ id: "rider", pane: "wA:p1", tab: "wA:t1", ui: true }), ledger = attachLedger(m, mkdtempSync(join(tmpdir(), "sb-riding-")));
	m.cwd = r.sb;
	await m.start();
	await m.promote();
	const made = newDispatch({ event: "ev1", requester: { id: "req", name: "api" }, tower: "sb-tower-wa", body: "Port the parser", cwd: r.sb, project: poolKey(r.sb).project, now, uid: "t_aaaaaaaaaa" });
	const it = kind === "posted" ? postItem(dir, { project: r.sb, task: { subject: "Port the parser", metadata: { cwd: r.sb } }, by: "boss", now })
		: postItemOnce(dir, withOutcome(withOffer(made, { to: "rider", at: now, by: "run", dlv: "0123456789abcdef", tower: "sb-tower-wa" }), "accepted", now)).item;
	const got = claimItem(dir, key, it.id, { by: "rider", now });
	assert.ok(!("refusal" in got), JSON.stringify(got));
	await m.call("todo", { action: "import", path: got.file, append: true });
	const [copy] = ledger.state.tasks;
	ledger.commit([{ ...copy!, status: "completed", handedOver: { to: `car:${HEAD}`, receipt: "r", line: "train 1224ha, car MP-1", at: "2026-12-24T00:00:00Z" } } as never]);
	if (busy) updateItem(dir, key, it.id, 1, (x) => ({ ...x, claim: { ...x.claim!, cars: undefined } })); // the item was locked when the todo was handed over
	writeFileSync(join(dir, AUTO_FILE), `${JSON.stringify(seal({ v: 1, rev: 1, on: true, since: "2026-11-25T00:00:00Z", by: { via: "pi", name: "test" } }))}\n`);
	const done = await m.tool("boss_wrap", { summary: "The parser is ported." });
	assert.equal((done.details as { wrapped?: boolean }).wrapped, true, JSON.stringify(done));
	await until(() => world.gone.has(m.id), "the session quit");
	const car = emptyCar({ project: "acme", app: "web", tickets: ["MP-1"], branch: "fix", head: HEAD, coordinator: "rider" });
	car.states.push({ state: "received", at: "2026-12-24T00:00:00Z", by, train: "2026-12-24-ha", departs: "next" });
	const told: string[] = [], cars = [car];
	let clock = now;
	const facts: MainFacts[] = [{ session: "other", name: "other", workspace: "w1", role: "main", state: "idle", workers: [], paneStatus: "idle", duty: "coordinator", worked: now - 20 * MIN }];
	const deps: PoolWatchDeps = {
		stateDir: dir, now: () => clock, log: () => {}, tell: async (to, text) => (told.push(`${to}: ${text}`), true), tellTower: async (_w, text) => (told.push(`tower: ${text}`), true), tellHead: async () => true, cwdOf: () => r.sb, live: () => new Set(["other"]),
		fate: CarBook.prototype.fate.bind({ waitCars: () => cars, unconfirmed: new Map(), todoRead: () => ({ lives: [], forwards: [] }) } as never),
	};
	const watch = createPoolWatch(deps);
	const look = async (ms = MIN) => { clock += ms; await watch.tick(facts, [{ v: 1, session: "other", updated: clock, doing: [], ready: [], open: 0 }]); return readItem(dir, key, it.id)!; };
	return { car, cars, look, told };
}

for (const kind of ["posted", "dispatched"] as const) {
	test(`F001 a main that wrapped at the receipt: its ${kind} item stays off the pool while the car rides, and is done with the landing`, async () => {
		const w = await wrapped(kind);
		for (const ms of [MIN, 60 * MIN, 30 * 60 * MIN]) assert.deepEqual([(await w.look(ms)).state, w.told], ["claimed", []], `the car still rides ${ms / MIN} min later`);
		w.car.states.push({ state: "landed", at: "2026-12-24T01:00:00Z", by, version: "1", commit: HEAD });
		assert.deepEqual([(await w.look()).state, w.told], ["done", []]);
	});
	test(`F001 a main that wrapped at the receipt: its ${kind} item is open again when the car comes back, and says why`, async () => {
		const w = await wrapped(kind);
		await w.look();
		w.car.states.push({ state: "returned", at: "2026-12-24T01:00:00Z", by, reason: "gate red: api" });
		const back = await w.look();
		assert.equal(back.state, "open");
		assert.match(back.history.at(-1)!.why!, /gate red: api/);
		if (kind === "dispatched") assert.equal((await w.look()).dispatch!.round, 2);
	});
}
test("F001 what the hand-over could not write on the claim, the closing session writes", async () => {
	assert.deepEqual((await (await wrapped("posted", true)).look()).claim!.cars, [`car:${HEAD}`]);
});

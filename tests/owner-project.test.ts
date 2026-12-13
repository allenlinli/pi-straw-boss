import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { type Envelope, openEnvelope } from "../src/link/envelope.ts";
import type { HolderCore, TeamRun } from "../src/link/holdertypes.ts";
import { HolderOwner } from "../src/link/holdowner.ts";
import { HolderSend } from "../src/link/holdsend.ts";
import type { TowerMessage } from "../src/link/kinds.ts";
import { poolKey, postItem } from "../src/pool/store.ts";
import { reserveTicket } from "../src/pool/tickets.ts";
import { ownerReply, type OwnerOps } from "../src/server/ownerops.ts";
import { fakeClock } from "./fake-clock.ts";
import { alice, bob, carol, config, rosterOf, stateOf, TEAM_HEX } from "./link/holder-world.ts";
import { LABELS, TEAM } from "./link/scenario.ts";

// Two project bindings. Bob belongs to both, Carol only to the other. Decode each outgoing
// envelope and answer it through the verified-message handler, without starting a relay.
function rig(t: TestContext, answerAfter = 0) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), "sb-owner-project-"))), clock = fakeClock();
	t.after(() => rmSync(root, { recursive: true, force: true }));
	const home = join(root, "work"), project = join(home, "repo"), other = join(root, "work-other");
	for (const p of [project, other]) mkdirSync(p, { recursive: true });
	const policy = config(home)(), runs = new Map<string, TeamRun>();
	policy.teams.set("other", { name: "other", project: other, share: "status" });
	for (const d of [bob, carol]) policy.trust.set(d.id, "dispatch");
	const sent: string[] = [], rosters = new Map([[TEAM_HEX, stateOf(rosterOf(), alice)], ["other", stateOf(rosterOf(["bob", "carol"]), alice)]]);
	const c = { now: clock.now, runs: () => runs, running: () => true, device: () => ({ keys: alice }), loadTeam: (team: string) => ({ state: rosters.get(team) }),
		o: { isHolder: () => true, config: () => policy, owner: { sleep: (ms: number) => new Promise<void>(r => clock.at(clock.elapsed() + ms, r)) } } } as unknown as HolderCore;
	const link = new HolderOwner(c, new HolderSend(c));
	let beforeReady = () => {};
	for (const [team, roster] of rosters) {
		const submit = async (build: (seq: number) => Envelope) => {
			const envelope = build(sent.length + 1), self = envelope.header.to[0]!;
			const opened = openEnvelope(envelope, { team: TEAM, self, roster, keys: roster.keys, lastSeq: new Map(), lastEphemeral: new Map(), now: clock.now() });
			assert.ok(opened.ok);
			const m = (opened.message as TowerMessage).owner!, header = { ...opened.header, from: self, to: [alice.id] };
			sent.push(`${team}:${self === bob.id ? "bob" : "carol"}:${m.op === "ask" ? m.ticket : m.op}`);
			if (m.op === "probe") beforeReady();
			else if (answerAfter) await new Promise<void>(resolve => clock.at(clock.elapsed() + answerAfter, resolve));
			await link.take(runs.get(team)!, { ...header, ts: clock.now() }, { op: m.op === "probe" ? "ready" : "no", id: m.id });
		};
		runs.set(team, { team, teamId: TEAM, caps: new Map([bob, carol].map(d => [d.id, { at: clock.now(), features: ["owner.point"] }])), outbox: { submit } } as unknown as TeamRun);
	}
	const ops: OwnerOps = { stateDir: root, now: clock.now, point: (...args) => link.lookup(...args), sleep: ms => new Promise<void>(resolve => clock.at(clock.elapsed() + ms, resolve)) };
	const local = (ticket: string) => ownerReply(ops, { cmd: "owner", ticket })!;
	const fresh = (ticket: string, pool?: unknown) => ownerReply(ops, { cmd: "owner-point", ticket, pool })!;
	const post = (project: string, ticket: string, subject = "work") => postItem(root, { project, by: "boss", now: clock.now(), task: { subject, metadata: { ticket } } });
	const reserve = (cwd: string, ticket: string) => {
		const held = reserveTicket(root, { cwd, ticket, session: "taker", now: clock.now() });
		assert.ok(!("refusal" in held));
		return held;
	};
	return { sent, local, fresh, post, reserve, project, other, policy, ops, clock, onProbe: (fn: () => void) => { beforeReady = fn; } };
}
const skipped = [bob, carol].map(d => ({ device: d === bob ? LABELS.bob : LABELS.carol, why: "not asked" }));
const expected = (id: string) => [`${TEAM_HEX}:bob:probe`, `${TEAM_HEX}:bob:${id}`];

// Let the real file sources drain before moving the test clock (as in server-owner.test.ts).
async function settle() {
	for (let quiet = 0; quiet < 10; quiet = process.getActiveResourcesInfo().some(r => r.startsWith("FSReq") || r === "CloseReq") ? 0 : quiet + 1) await new Promise(r => setImmediate(r));
}

test("ownerteam-review-F001: a slow trainboard does not delay the probe or the reply collected at five seconds", async t => {
	const r = rig(t, 4900), id = "WEB-9", probeTimes: number[] = [];
	r.reserve(r.project, id);
	r.onProbe(() => probeTimes.push(r.clock.elapsed()));
	r.ops.sources = { trainboard: () => new Promise(resolve => r.clock.at(2000, () => resolve([]))) };
	const first = r.local(id);
	await settle();
	r.clock.advance(2000);
	assert.deepEqual((await first).unknown, [{ device: LABELS.bob, why: "pending" }, skipped[1]]);
	r.clock.advance(2900);
	await settle();
	r.clock.advance(100);
	delete r.ops.sources;
	const again = await r.local(id);
	assert.deepEqual(probeTimes, [0]);
	assert.deepEqual(again.peers, [{ device: LABELS.bob, hit: false }]);
	assert.deepEqual(r.sent, expected(id));
});

test("ownerteam-review-F001: the pool read finishes after its cutoff and cannot issue a late probe", async t => {
	const r = rig(t), id = "WEB-10";
	r.reserve(r.project, id);
	const first = r.local(id);
	// The reservation is on disk. Time out before the asynchronous read can complete.
	r.clock.advance(2000);
	const result = await first;
	assert.ok((result.partial as string[]).includes("pool"));
	assert.deepEqual(result.unknown, skipped);
	await settle();
	assert.deepEqual(r.sent, []);
	await r.local(id);
	assert.deepEqual(r.sent, expected(id));
});

test("a claim identifies its reserved project even with the same id in two pools; only that team's outbox gets the id", async t => {
	const r = rig(t), id = "PRIVATE-7", a = r.reserve(r.project, id), b = r.reserve(r.other, id);
	const first = await r.fresh(id, a.key);
	assert.deepEqual(r.sent.splice(0), expected(id));
	assert.deepEqual(first, { ok: true, peers: [{ device: LABELS.bob, hit: false }], unknown: skipped.slice(1) });
	await r.fresh(id, b.key);
	assert.deepEqual(r.sent, ["other:bob:probe", `other:bob:${id}`, "other:carol:probe", `other:carol:${id}`]);
});

test("unknown ids, a mismatched or missing pool and a released reservation are not asked, not a no", async t => {
	const r = rig(t), a = r.reserve(r.project, "APP-1");
	for (const pool of [undefined, "../work", {}, a.key, poolKey(r.other).key]) {
		assert.deepEqual(await r.fresh("APP-2", pool), { ok: true, unknown: skipped });
	}
	assert.ok(a.release(true));
	assert.deepEqual(await r.fresh("APP-1", a.key), { ok: true, unknown: skipped });
	assert.deepEqual(r.sent, []);
});

test("ordinary lookups require exact, unambiguous evidence, not a prefix or a mention; preserve local hits and hide the project", async t => {
	const r = rig(t);
	r.post(r.project, "WEB-1", "see WEB-2");
	for (const id of ["WEB-2", "WEB-3", "org/web#99", "#7"]) {
		const result = await r.local(id);
		assert.deepEqual(result.unknown, skipped);
		assert.equal((result.owners as unknown[]).length, id === "WEB-2" ? 1 : 0);
	}
	assert.deepEqual(r.sent, []);
	const found = await r.local("web-1");
	assert.deepEqual(r.sent.splice(0), expected("web-1"));
	assert.ok(!JSON.stringify(found).includes(r.project));
	r.post(r.other, "WEB-1");
	const ambiguous = await r.local("WEB-1");
	assert.equal((ambiguous.owners as unknown[]).length, 2);
	assert.deepEqual(ambiguous.unknown, skipped);
	assert.equal(ambiguous.peers, undefined);
	assert.deepEqual(r.sent, []);
});

test("recent replies belong to a project as well as an id, including after the matching reservation moves", async t => {
	const r = rig(t), id = "WEB-7", a = r.reserve(r.project, id);
	await r.fresh(id, a.key);
	r.sent.length = 0;
	assert.ok(a.release(true));
	r.reserve(r.other, id);
	await r.local(id);
	assert.deepEqual(r.sent, ["other:bob:probe", `other:bob:${id}`, "other:carol:probe", `other:carol:${id}`]);
});

test("a binding symlink moved between probe and ready cannot carry a ticket outside the team", async t => {
	const r = rig(t), id = "WEB-8", a = r.reserve(r.project, id), alias = join(r.other, "binding");
	symlinkSync(r.project, alias, "dir");
	r.policy.teams.get(TEAM_HEX)!.project = alias;
	r.onProbe(() => { unlinkSync(alias); symlinkSync(r.other, alias, "dir"); });
	await r.local(id);
	assert.deepEqual(r.sent, [`${TEAM_HEX}:bob:probe`]);
	assert.ok(a.pending());
});

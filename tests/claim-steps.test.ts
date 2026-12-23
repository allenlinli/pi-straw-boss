import assert from "node:assert/strict";
import { existsSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { openStore, storeDirFor } from "@weihung1017/work-store";
import { claimOp } from "@weihung1017/work-store/rules";
import { writeHeir } from "../src/carry.ts";
import { sweepMoves } from "../src/pool/post.ts";
import { poolDir, poolKey, poolsDir, readItems } from "../src/pool/store.ts";
import { handOnTickets } from "../src/pool/tickets.ts";
import { type Agent, until, World } from "./fakes.ts";
import { attachRealLedger } from "./real-tools.ts";
import { repos } from "./topic-fixture.ts";

// The steps the question about claimed work names (docs/specs/2026-12-24-claims.md, "Giving back"), taken with the real ledger, the real team_work, sb's own pool and a work store that holds the ticket.

let w: World, r: ReturnType<typeof repos>, key: string, clock: number;
beforeEach(() => {
	w = new World(); r = repos(); key = poolKey(r.sb).key; clock = 0;
	const store = openStore(storeDirFor(r.sb).dir);
	store.init({ root: r.sb }); store.setBinding({ source: "linear", targets: ["MP"] });
	const { uid } = store.create("sync", { local: { title: "Issue", state: "open" }, remote: { id: "MP-1", target: "MP", source: "linear", cache: { type: "unstarted" } } });
	store.transactSteps(uid, "ttt", [(x) => claimOp(x, { kind: "user", user: "me" }, { now: Date.now(), who: { user: "me" }, link: () => undefined })]);
});
afterEach(async () => { await w.stopAll(); rmSync(r.root, { recursive: true, force: true }); });

/** A main without a terminal, as on an unattended device: nobody can confirm anything. */
async function main(id: string): Promise<Agent> {
	const a = w.agent({ id, tab: `w${id}:t1`, pane: `w${id}:p1`, deps: { now: () => Date.now() + clock } });
	a.cwd = r.sb;
	await attachRealLedger(a, r.sb);
	await a.start(); await a.promote(); await a.run();
	return a;
}
/** What `team_work start` does here once the source has given it the ticket. */
const start = (a: Agent, ticket = "MP-1") => { const out: { refuse?: string } = {}; a.emit("teamwork:claiming", { v: 1, sessionId: a.id, cwd: r.sb, ticket, out }); return out.refuse; };
const holder = (ticket = "mp-1") => { const file = join(poolDir(w.stateDir, key), "tickets", `${ticket}.json`); return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { session: string }).session : undefined; };
const posted = () => readItems(w.stateDir, key).filter((i) => i.posted.by.startsWith("session:"));
const said = (x: Awaited<ReturnType<Agent["call"]>>) => x.result.content.map((c) => c.text).join("\n");
/** A call that did what it says. */
async function ok(a: Agent, name: string, params: Record<string, unknown>) {
	const x = await a.call(name, params), error = (x.result.details as { error?: string } | undefined)?.error;
	assert.ok(!x.isError && !error, `${name} ${JSON.stringify(params)}: ${said(x)}`);
	return x;
}
async function working(a: Agent, todo: object = { subject: "MP-1 work", metadata: { ticket: "MP-1" } }) {
	assert.equal(start(a), undefined);
	await ok(a, "todo", { action: "create", ...todo });
	await ok(a, "todo", { action: "update", id: 1, status: "in_progress" });
}
const move = (a: Agent, more: object = {}) => ok(a, "todo", { action: "move", ids: [1], to: "pool", ...more });

for (const [what, todo] of [["by its metadata", undefined], ["by its subject", { subject: "MP-1 work" }]] as const)
	test(`F101: a todo of a held ticket (${what}) that is moved to the pool can be claimed by another main, who can start the ticket and return it, and then the first takes it back`, async () => {
		const first = await main("first"), second = await main("second");
		await working(first, todo);
		await move(first);
		assert.equal(holder(), "first", "nothing is posted yet");
		await first.fire("agent_end");
		const [item] = posted();
		assert.deepEqual([item?.state, holder()], ["open", undefined]);
		await ok(second, "pool", { action: "claim", item: item!.id });
		assert.equal(start(second), undefined);
		assert.equal(holder(), "second");
		await ok(second, "pool", { action: "return", item: item!.id });
		assert.deepEqual([posted()[0]?.state, holder()], ["open", undefined], "a return as well");
		await ok(first, "pool", { action: "claim", item: item!.id });
		assert.equal(start(first), undefined);
	});

test("F101: deleting the copy of a claimed item gives the ticket back with it", async () => {
	const first = await main("first"), second = await main("second");
	await working(first); await move(first); await first.fire("agent_end");
	await ok(second, "pool", { action: "claim", item: posted()[0]!.id });
	assert.equal(start(second), undefined);
	await ok(second, "todo", { action: "update", id: 1, status: "deleted" });
	assert.deepEqual([posted()[0]?.state, holder()], ["open", undefined]);
});

test("F101: another session's claim on the ticket stays, and so does the mover's own while its post fails", async () => {
	const first = await main("first"), second = await main("second");
	assert.equal(start(second), undefined);
	await ok(first, "todo", { action: "create", subject: "MP-1 notes", metadata: { ticket: "MP-1" } });
	await move(first); await first.fire("agent_end");
	assert.deepEqual([posted().length, holder()], [1, "second"]);
	await ok(second, "todo", { action: "create", subject: "MP-1 work", metadata: { ticket: "MP-1" } });
	const { movePath } = (await move(second)).result.details as { movePath: string }, journal = join(poolsDir(w.stateDir), "move-posts"), aside = `${journal}-aside`;
	renameSync(journal, aside); writeFileSync(journal, "no folder");
	await second.fire("agent_end");
	assert.deepEqual([posted().length, holder()], [1, "second"], "nothing was posted");
	rmSync(journal); renameSync(aside, journal);
	sweepMoves(w.stateDir, dirname(movePath), Date.now(), (from) => (from === "second" ? r.sb : undefined));
	assert.deepEqual([posted().length, holder()], [2, undefined], "the server's next try");
});

test("F101: a move the server posts for a session that handed over frees the claim its successor took over, not one made after the move", async () => {
	for (const again of [false, true]) {
		const a = await main(again ? "c" : "a"), heir = await main(again ? "d" : "b"), before = posted().length;
		await working(a);
		const { movePath } = (await move(a)).result.details as { movePath: string };
		writeHeir(w.stateDir, a.id, heir.id, Date.now());
		handOnTickets(w.stateDir, (s) => s === a.id, heir.id);
		if (again) { clock = 60_000; assert.equal(start(heir), undefined, "it starts the ticket itself, a minute later"); }
		sweepMoves(w.stateDir, dirname(movePath), Date.now() + 120_000, (from) => (from === a.id ? r.sb : undefined));
		assert.deepEqual([posted().length - before, holder()], [1, again ? heir.id : undefined]);
	}
});

test("F101: fresh work posted for a ticket frees the poster's claim on it; work that only mentions one does not", async () => {
	const first = await main("first");
	assert.equal(start(first), undefined);
	await ok(first, "pool", { action: "post", what: "Clean up after MP-1" });
	assert.equal(holder(), "first");
	await ok(first, "pool", { action: "post", what: "Write the notes", ticket: "MP-1" });
	assert.equal(holder(), undefined);
});

test("F101: a wrap posts what was moved, and the claim goes with it", async () => {
	const first = await main("first");
	await working(first); await move(first);
	const wrapping = first.call("boss_wrap", { summary: "Finished." });
	await until(() => posted().length === 1 && holder() === undefined, "the move posted and the ticket free");
	await Promise.race([wrapping, new Promise((done) => setTimeout(done, 1000).unref())]);
});

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Session } from "../src/herdr.ts";
import { opener, type LedgerRow } from "../src/opener.ts";
import { CarLanding } from "../src/server/carlanding.ts";
import { slotOf } from "../src/server/record.ts";
import { noteTrains } from "../src/server/trainnote.ts";
import { putLedger, readLedger } from "../src/server/towerstore.ts";
import { directTrain } from "../src/server/towertrain.ts";
import { boardPath } from "../src/train/board.ts";
import { departureFile } from "../src/train/departure.ts";
import { FakeHerdr } from "./fakes.ts";
import { CODE, SHA_A, slip } from "./train-fixtures.ts";
import { MANIFEST_HEADER, rig, run } from "./train-guard-rig.ts";

const train = { project: "acme", code: CODE }, integ = { id: "integ-1", name: "integ acme" };
const text = `${MANIFEST_HEADER}  base: develop\n\n${slip({ accept: "none" })}\n`;
const retry = (id = "train-1", body = text) => `retry-before-assembly: ${id}\n${body}`;
const abort = { why: "blocked", message: "abort-before-assembly", reply: false };

function fixture(t: TestContext) {
	const stateDir = realpathSync(mkdtempSync(join(tmpdir(), "psb-retry-"))), dir = join(stateDir, "repo");
	t.after(() => rmSync(stateDir, { force: true, recursive: true }));
	mkdirSync(join(dir, ".straw-boss"), { recursive: true });
	writeFileSync(join(dir, ".straw-boss", "apps.json"), JSON.stringify({ integration: { project: "acme" }, apps: [{ name: "web", dir: ".", integration: { stages: ["merge"], base: "develop" } }] }));
	const slot = slotOf(stateDir), h = new FakeHerdr(), ledger = { entries: () => readLedger(slot, "wA", Date.now()), put: (r: LedgerRow) => putLedger(slot, "wA", r, Date.now()) };
	h.workspace("wA").worktree = { checkout_path: dir };
	h.addPane("wA:p1", "wA:t1").tokens = { sb_role: "main", sb_duty: "integrator" };
	const located = (paneId: string) => ({ status: "ok", paneId });
	let sessions: Session[] = [{ ...integ, herdrLocation: located("wA:p1") }], n = 0;
	const delivered: string[] = [], closed: string[] = [], queued: string[] = [];
	const old = () => h.pane(ledger.entries()[0]!.opened!.pane);
	h.onAgentStart = p => {
		p.tokens.sb_role = "train";
		p.agent_status = "idle";
		sessions.push({ id: `train-${++n}`, status: "idle", herdrLocation: located(p.pane_id) });
	};
	const book = new CarLanding({ now: Date.now } as never);
	let remote = "https://example.com/first";
	const start = () => noteTrains(opener({ stateDir, cwd: dir, ledger, run: h.runFor("wA:p7"), workspaceId: "wA", tower: () => ({ id: "tower", name: "tower" }), sleep: async () => {}, sessions: async () => sessions,
		send: async (to, body) => { delivered.push(`${to}: ${body}`); return { status: "sent" }; } }), {
		checkout: async () => dir, error: assert.fail, cars: { noteTrain: book.noteTrain.bind(book), appNamesOf: async () => ["web"], appRemotesOf: async () => ({}), remoteOf: async () => remote },
	});
	const d = { identity: "tower", stateDir, open: start(), read: async () => ({ sessions, ps: h.panes }), openedAnywhere: (_id: string): string | undefined => undefined,
		close: async (session: string, proof?: unknown) => {
			assert.ok(proof, "dedicated pre-assembly request, not a normal close");
			closed.push(session);
			const pane = old();
			sessions = sessions.filter(s => s.id !== session);
			h.panes = h.panes.filter(p => p !== pane);
			return { main: session, closed: true };
		} };
	async function send(body = text, from = integ) {
		let reply = "";
		await directTrain(d, { ws: "wA", from, message: { id: "request", text: body }, reply: async line => { reply = line; }, seen() {}, queue: line => void queued.push(line), log() {} }, train);
		return reply;
	}
	return { ledger, d, send, delivered, closed, queued, old, h, sessions, stateDir, restart: () => { d.open = start(); }, changeRemote: () => { remote = "https://example.com/later"; }, record: () => book.trainOf(train.project, CODE) };
}

test("one acknowledged retirement, one replacement and only the original manifest, even on concurrent retries and a restart", async t => {
	const f = fixture(t);
	assert.match(await f.send(), /session train-1/);
	const snapshot = departureFile(f.stateDir, train.project, CODE), before = readFileSync(snapshot, "utf8");
	f.changeRemote();
	assert.match(await f.send(), /already opened.*session train-1/);
	f.restart();
	const replies = await Promise.all([f.send(retry()), f.send(retry()), f.send()]);
	assert.match(replies[2]!, /already opened.*session train-2/);
	assert.deepEqual(f.ledger.entries()[0]!.retired?.map(r => r.session), ["train-1"]);
	assert.deepEqual(f.closed, ["train-1"], replies.join("; "));
	assert.equal(f.delivered.length, 2);
	assert.ok(f.delivered[1]!.endsWith(`Request, verbatim:\n${text}`));
	assert.ok(!f.delivered[1]!.includes("retry-before-assembly"));
	assert.equal(f.record()?.session, "train-2");
	assert.equal(f.record()?.url, "https://example.com/first");
	assert.deepEqual(f.record()?.heads, [SHA_A]);
	assert.equal(f.h.panes.filter(p => p.tokens.sb_train).length, 1);
	assert.equal(readFileSync(snapshot, "utf8"), before);
	assert.match(await f.send(), /already opened.*session train-2/);
	f.restart();
	assert.match(await f.send(), /already opened.*session train-2/);
	await f.send(retry());
	assert.equal(f.delivered.length, 2);
	assert.deepEqual(f.closed, ["train-1"]);
	assert.deepEqual(f.queued, []);
});

test("a stale id, a different sender, a remote or non-integrator and a different byte of the manifest confer no retry", async t => {
	const f = fixture(t);
	await f.send();
	for (const msg of [retry("train"), retry("other"), retry("train-1", text + "\n"), retry("train-1", text.replace("develop", "other")), retry("train-1", retry())]) assert.match(await f.send(msg), /no train opened/);
	await f.send(retry(), { id: "stranger", name: integ.name });
	f.d.openedAnywhere = () => "peer";
	await f.send(retry());
	assert.deepEqual(f.closed, []);
	assert.deepEqual(f.queued, []);
	assert.equal(f.delivered.length, 1);
});

test("a busy, missing or ambiguous train, or any board evidence, prevents retirement", async t => {
	const f = fixture(t);
	await f.send();
	const old = f.old();
	old.agent_status = "working";
	assert.match(await f.send(retry()), /no train opened/);
	old.agent_status = "idle";
	const session = f.sessions.pop()!;
	assert.match(await f.send(retry()), /no train opened/);
	f.sessions.push(session);
	f.h.addPane("wA:p2", "wA:t2").tokens = { ...old.tokens };
	assert.match(await f.send(retry()), /no train opened/);
	f.h.panes.pop();
	const board = boardPath(f.stateDir, train.project, CODE);
	mkdirSync(join(board, ".."), { recursive: true });
	writeFileSync(board, "unreadable");
	assert.match(await f.send(retry()), /no train opened/);
	assert.equal(readFileSync(board, "utf8"), "unreadable");
	assert.deepEqual(f.closed, []);
	assert.equal(f.delivered.length, 1);
});

test("a refusal or a close without observed exit never authorizes a second writer", async t => {
	const f = fixture(t);
	await f.send();
	f.d.close = async () => { throw new Error("no abort declaration"); };
	assert.match(await f.send(retry()), /no abort declaration/);
	f.d.close = async main => ({ main, closed: true });
	assert.match(await f.send(retry()), /no train opened/);
	assert.equal(f.delivered.length, 1);
	assert.match(await f.send(), /already opened.*session train-1/);
});

test("a car added since departure, a mismatched snapshot or duplicate opening rules out a retry", async t => {
	const f = fixture(t);
	await f.send();
	const row = f.ledger.entries()[0]!, snapshot = departureFile(f.stateDir, train.project, CODE), original = readFileSync(snapshot, "utf8");
	writeFileSync(snapshot, JSON.stringify({ ...JSON.parse(original), project: "other" }));
	assert.match(await f.send(retry()), /no train opened/);
	writeFileSync(snapshot, original);
	f.ledger.put({ ...row, opened: { ...row.opened!, kept: { ...row.opened!.kept!, joined: ["b".repeat(40)] } } });
	assert.match(await f.send(retry()), /no train opened/);
	f.ledger.put(row);
	f.ledger.put({ ...row, key: "another" });
	assert.match(await f.send(retry()), /no train opened/);
	assert.deepEqual(f.closed, []);
	assert.equal(f.delivered.length, 1);
});

test("no new handoff on a board race or a ledger write failure, and no reuse by a different manifest", async t => {
	for (const race of ["board", "write"]) {
		const f = fixture(t);
		await f.send();
		const close = f.d.close;
		f.d.close = async (session, proof) => {
			const ack = await close(session, proof);
			if (race === "board") mkdirSync(join(boardPath(f.stateDir, train.project, CODE), ".."), { recursive: true });
			else f.ledger.put = () => { throw new Error("disk full"); };
			return ack;
		};
		assert.match(await f.send(retry()), /no train opened/);
		assert.deepEqual(f.closed, ["train-1"]);
		f.restart();
		assert.match(await f.send(text.replace("develop", "next")), /no train opened/);
		assert.equal(f.delivered.length, 1);
	}
});

test("a train can declare preflight abort only before its steps and cannot start work once it has", async () => {
	const r = rig({ manifest: text });
	const declare = () => r.fire("tool_call", { toolName: "call_tower", input: { ...abort } });
	assert.equal(await declare(), undefined);
	assert.match((await r.fire("tool_call", { toolName: "todo", input: { action: "create", subject: "assemble", metadata: { sb: run(r, { kind: "assemble" }) } } }))?.reason ?? "", /abort-before-assembly/);
	const underway = rig({ manifest: text });
	await underway.begin(run(underway, { kind: "assemble" }));
	assert.match((await underway.fire("tool_call", { toolName: "call_tower", input: abort }))?.reason ?? "", /assembl|step/);
});

import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { HEAD_KEY } from "../src/headkey.ts";
import { guiNamespace } from "../src/bridgewire.ts";
import { attentionOf, startAttention } from "../src/server/attention.ts";
import { readAttention, writeAttention } from "../src/server/attentionfile.ts";
import { addWait, updateMemory } from "../src/server/towermemory.ts";
import { towerDir } from "../src/server/towerstore.ts";
import { DialogViews, OPEN_STALE_MS } from "../src/link/dialogs-out.ts";
import { TowerWorld } from "./tower-world.ts";
import { run } from "../src/server/cli.ts";
import { ServerWorld, until } from "./server-world.ts";

test("attention without a server or a snapshot prints only a versioned unknown, without starting a server", async () => {
	const w = new ServerWorld();
	try {
		let stdout = "";
		const code = await run(["attention"], { stateDir: w.stateDir, env: w.env, out: s => stdout += s, err: () => {} });
		assert.equal(code, 0, "attention is a file-only CLI command");
		const value = JSON.parse(stdout);
		assert.deepEqual(Object.keys(value).sort(), ["computedAt", "freshForMs", "scope", "state", "v"]);
		assert.equal(value.state, "unknown");
		assert.equal(value.v, 1);
		assert.equal(w.record(), undefined);
	} finally { await w.close(); }
});

test("CLI reads a private atomic snapshot, never the control record, and expires both positive and negative readings", async () => {
	const w = new ServerWorld(), file = join(w.stateDir, "attention.json");
	try {
		mkdirSync(w.stateDir, {recursive: true});
		let at = Date.now();
		const read = async () => {
			let out = "";
			assert.equal(await run(["attention"], { env: w.env, ctx: { now: () => at }, out: s => out += s }), 0);
			return JSON.parse(out);
		};
		for (const state of ["active", "clear"] as const) {
			await writeAttention(w.stateDir, state, at);
			const r = await read();
			assert.equal(r.state, state);
			assert.equal(r.computedAt, new Date(at).toISOString());
			assert.equal(statSync(file).mode & 0o777, 0o600);
			writeFileSync(file, JSON.stringify({ ...r, subject: "private" }));
			assert.deepEqual(await read(), r, "never echo arbitrary fields");
			at += r.freshForMs + 1;
			assert.equal((await read()).state, "unknown");
		}
		await writeAttention(w.stateDir, "clear", at + 1);
		assert.equal((await read()).state, "unknown");
		writeFileSync(file, "{broken");
		assert.equal((await read()).state, "unknown");
	} finally { await w.close(); }
});

test("complete reads, partial reads, and owner waits in the existing workspace and head memories", async () => {
	const w = new ServerWorld(), at = Date.now();
	try {
		let link: boolean | undefined = false, run = false, loaded = true;
		const d = { slot: w.slot, now: () => at, towers: () => ({ keys: [HEAD_KEY, "wA"], complete: loaded }), sessions: async () => [], hub: () => ({ attention: () => false }), linkDialog: () => link, runDialog: () => run };
		assert.equal(await attentionOf(d), "clear");
		loaded = false; assert.equal(await attentionOf(d), "unknown"); loaded = true;
		link = undefined; assert.equal(await attentionOf(d), "unknown");
		for (const ws of ["wA", HEAD_KEY]) {
			updateMemory(w.slot, ws, at, m => addWait(m, at, "run", { for: "boss", text: "private" }));
			assert.equal(await attentionOf(d), "active", "one open wait suffices even with Link unavailable");
			updateMemory(w.slot, ws, at, m => { m.entries[0]!.state = "resolved"; });
			assert.equal(await attentionOf(d), "unknown");
		}
		link = false;
		updateMemory(w.slot, "wA", at, m => {
			const e = addWait(m, at - 400_000, "run", { for: "boss", text: "past due", dueMin: 5 }); e.parked = true;
			addWait(m, at, "run", { for: "agent", text: "CI", on: { id: "ci", name: "train" } });
		});
		assert.equal(await attentionOf(d), "clear", "neither a parked lapsed wait nor CI needs the boss");
		writeFileSync(join(towerDir(w.slot, "wA"), "memory.json"), "bad");
		assert.equal(await attentionOf(d), "unknown");
		run = true; assert.equal(await attentionOf(d), "active");
	} finally { await w.close(); }
});

test("forwarded inbox excludes other teams, withdrawn memberships, answered, closed and expired cards", () => {
	const v = new DialogViews(), team = "team", members = new Map([["box", true]]);
	const card = { team, device: "box", dialogId: "d", digest: "digest", owner: "private", dialog: "private", at: 100 };
	v.put(card);
	assert.equal(v.waiting(team, members, 101), true);
	assert.equal(v.waiting("other", members, 101), false);
	assert.equal(v.waiting(team, new Map(), 101), false);
	assert.equal(v.waiting(team, members, 101 + OPEN_STALE_MS), false);
	v.get("box", "d")!.answered = true; assert.equal(v.waiting(team, members, 101), false);
	v.put(card); v.close("box", "d", "local", 101); assert.equal(v.waiting(team, members, 101), false);
});

test("an unchanged state gets a heartbeat; a read in flight cannot overwrite shutdown", async () => {
	const w = new ServerWorld(); mkdirSync(w.stateDir, { recursive: true });
	let at = Date.now(), read: () => Promise<"clear"> = async () => "clear";
	const watcher = startAttention(w.stateDir, () => at, () => read(), () => assert.fail("write"));
	try {
		await watcher.initial; await watcher.tick();
		at += 60_000; await watcher.tick();
		assert.equal((await readAttention(w.stateDir, () => at)).computedAt, new Date(at).toISOString());
		let finish!: (s: "clear") => void;
		const late = new Promise<"clear">(resolve => finish = resolve); read = () => late;
		const pass = watcher.tick(); await watcher.stop(); finish("clear"); await pass;
		assert.equal((await readAttention(w.stateDir, () => at)).state, "unknown");
	} finally { await watcher.stop(); await w.close(); }
});

test("a primary server with no page publishes open tracked hub approvals, not a closed Allow or an idle pane", async () => {
	const w = new TowerWorld(); w.setFlag(true);
	try {
		const s = await w.start({ gui: false });
		await s.handle.ready;
		const file = join(w.stateDir, "attention.json"), server = w.record()!.intercomId!, client = w.client(server)!, namespace = guiNamespace(server);
		const state = () => JSON.parse(readFileSync(file, "utf8")).state;
		client.broker({ type: "extension_owner", namespace, ownerId: server, ownerEpoch: "test-epoch" });
		w.sessions = [{ id: "main", status: "idle", herdrLocation: { status: "current", paneId: "pane" } }];
		const relay = (owner?: string) => client.broker({ type: "extension_message", fromSessionId: "main", namespace, payload: { version: 1, type: "dialogs", bridgeId: "bridge", file: "/private", pane: "pane", dialogs: owner ? [{ id: "id", toolCallId: "call", owner, digest: "a".repeat(64), select: { title: "private", choices: [{label: "yes"}] } }] : [], closed: owner ? [] : [{ id: "id", by: "local", allow: true }] } });
		for (const owner of ["rpiv", "straw-link-gate", "straw-link-request"]) {
			relay(owner); await until(() => state() === "active", `${owner}: open`);
			assert.doesNotMatch(readFileSync(file, "utf8"), /private|bridge|pane|call|main/);
			relay(); await until(() => state() === "unknown", "no holder: not clear");
		}
		await s.handle.shutdown(); assert.equal(state(), "unknown");
	} finally { await w.close(); }
});

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FakeHerdr } from "./fakes.ts";
import { fakeClock } from "./fake-clock.ts";
import { recordPath } from "../src/roles.ts";
import { readRecord } from "../src/stragglerrecord.ts";
import { type StragglerDeps, stragglers } from "../src/stragglers.ts";
import type { Session } from "../src/herdr.ts";

// The straggler look (docs/specs/2026-12-01-straggler-rescue.md S2 to S7): a main's start scan and its confirm looks, told once, with the record written before each send.

const q = (v: string) => `'${v.replace(/'/g, "'\\''")}'`;
const MIN = 61_000;

function world() {
	const dir = mkdtempSync(join(tmpdir(), "psb-strays-")), state = join(dir, "state"), clock = fakeClock(Date.now());
	const herdr = new FakeHerdr();
	herdr.addPane("wA:p1", "wA:t1", "pi");
	const sent: { text: string; details: unknown }[] = [], told: string[] = [], notes: string[] = [], events: unknown[] = [], sessions: Session[] = [];
	const mainFile = (id: string) => {
		const f = join(dir, `2026-12-01T00-00-00-000Z_${id}.jsonl`);
		writeFileSync(f, `${JSON.stringify({ type: "session", id })}\n`);
		mkdirSync(join(dir, "artifacts", id, "subagent-activity"), { recursive: true });
		mkdirSync(join(dir, "artifacts", id, "subagent-scripts"), { recursive: true });
		return f;
	};
	const old = (ms = 10 * 60_000) => (clock.now() - ms) / 1000;
	/** A run of the launcher `launcherId`: its script, its activity, and its session (a task and a tool call left open). */
	const run = (launcherId: string, id: string, name: string, o: { autoExit?: boolean } = {}) => {
		const session = join(dir, `2026-12-01T00-01-00-000Z_${id}-aaaaaaaa-bbbbbbbb-cccc.jsonl`), art = join(dir, "artifacts", launcherId), script = join(art, "subagent-scripts", `${name}-${id}.sh`);
		writeFileSync(script, `#!/bin/bash\n# Subagent launch script for ${name}\n# Generated: ${new Date(clock.now() - 20 * 60_000).toISOString()}\n# Session: ${session}\n# Surface: wA:p9\nPI_SUBAGENT_NAME=${q(name)} PI_SUBAGENT_AGENT='worker' PI_SUBAGENT_SESSION=${q(session)} PI_SUBAGENT_ID=${q(id)} PI_SUBAGENT_AUTO_EXIT=${o.autoExit === false ? 0 : 1} pi --session ${q(session)}\n`);
		writeFileSync(join(art, "subagent-activity", `${id}.json`), JSON.stringify({ updatedAt: clock.now() - 10 * 60_000 }));
		writeFileSync(session, [{ type: "session", id: `kid-${id}`, cwd: dir }, { type: "message", timestamp: new Date(clock.now() - 11 * 60_000).toISOString(), message: { role: "user", content: [{ type: "text", text: "do it" }] } }, { type: "message", timestamp: new Date(clock.now() - 10 * 60_000 - 5000).toISOString(), message: { role: "assistant", stopReason: "toolUse", content: [{ type: "toolCall", id: "c1", name: "bash", arguments: {} }] } }].map((r) => JSON.stringify(r)).join("\n") + "\n");
		utimesSync(session, old(), old());
		return { session, script };
	};
	const record = (file: string, to?: string) => {
		mkdirSync(join(state, "roles"), { recursive: true });
		writeFileSync(recordPath(state, file), JSON.stringify({ role: "main", pane: "wA:p1", tab: "wA:t1", workspace: "wA", file, at: 1, ...(to ? { handedOver: { at: 2, to, rotated: true } } : {}) }));
	};
	const make = (file: string, o: Partial<StragglerDeps> = {}) => stragglers({
		run: herdr.runFor("wA:p1"), now: clock.now, stateDir: state, file: () => file, entries: () => [], sessions: async () => sessions, children: () => [], todos: () => undefined,
		deliver: (text, details) => void sent.push({ text, details }), tell: (t) => void told.push(t), note: (t) => void notes.push(t), emit: (_e, p) => void events.push(p), windows: false, ...o,
	});
	return { dir, state, clock, herdr, sent, told, notes, events, sessions, mainFile, run, record, make, close: () => rmSync(dir, { recursive: true, force: true }) };
}

test("a main restarted with a gone run is told once, after two looks a minute apart; a /reload tells nothing new", async () => {
	const w = world(), main = w.mainFile("aaaa0001"), r = w.run("aaaa0001", "0accb6d1", "api-worker"), look = w.make(main);
	await look.start();
	assert.equal(w.sent.length, 0, "seen gone once");
	w.clock.advance(15_000);
	await look.poll();
	assert.equal(w.sent.length, 0, "not a minute yet");
	w.clock.advance(MIN);
	await look.poll();
	assert.equal(w.sent.length, 1);
	const line = w.sent[0]!.text.split("\n").find((l) => l.trim().startsWith("subagent_resume "))!;
	const call = JSON.parse(line.trim().slice("subagent_resume ".length));
	assert.deepEqual([call.sessionPath, call.name], [r.session, "api-worker"]);
	assert.match(call.message, /Your last turn was cut: the tool call `bash` got no result/);
	assert.equal(readRecord(main).runs["0accb6d1"]?.state, "offered");
	assert.match(w.told.join("\n"), /1 subagent run of this main stopped without reporting/);
	assert.equal(w.notes.length, 1);
	w.clock.advance(MIN);
	await look.poll();
	assert.equal(w.sent.length, 1, "once");
	const again = w.make(main);
	await again.start();
	w.clock.advance(MIN);
	await again.poll();
	assert.equal(w.sent.length, 1, "a reload tells nothing new");
	w.close();
});

test("a .exit is delivered encoded, with subagent:run-end emitted once", async () => {
	const w = world(), main = w.mainFile("aaaa0002"), r = w.run("aaaa0002", "r2", "scout-a");
	writeFileSync(r.session, `${JSON.stringify({ type: "message", timestamp: new Date(w.clock.now() - 10 * 60_000).toISOString(), message: { role: "assistant", stopReason: "stop", content: [{ type: "text", text: "found it\n\x1b[31mred" }] } })}\n`, { flag: "a" });
	utimesSync(r.session, (w.clock.now() - 10 * 60_000) / 1000, (w.clock.now() - 10 * 60_000) / 1000);
	writeFileSync(`${r.session}.exit`, JSON.stringify({ type: "done" }));
	const look = w.make(main);
	await look.start();
	assert.equal(w.sent.length, 1);
	assert.match(w.sent[0]!.text, /Finished while you were away[\s\S]*<<< the text of subagent scout-a[\s\S]*\| found it\n\| \\x1b\[31mred/);
	assert.deepEqual(w.events, [{ v: 1, id: "r2", kind: "result", name: "scout-a", sessionFile: r.session }]);
	w.clock.advance(MIN);
	await look.poll();
	await w.make(main).start();
	assert.equal(w.events.length, 1);
	assert.equal(w.sent.length, 1);
	w.close();
});

test("a running run is watched and its .exit delivered; a foreign pane is listed, then offered once its pi is gone", async () => {
	const w = world(), main = w.mainFile("aaaa0003"), a = w.run("aaaa0003", "ra", "runner"), b = w.run("aaaa0003", "rb", "doc-fix");
	Object.assign(w.herdr.addPane("wA:p7", "wA:t1"), { agent_status: "working", agent_session: { value: a.session }, processes: [{ pid: 11, name: "bash", argv0: "bash", argv: ["bash", a.script] }] });
	Object.assign(w.herdr.addPane("wB:p3", "wB:t1"), { agent_status: "idle", agent_session: { value: b.session }, processes: [{ pid: 12, name: "pi", argv0: "pi", argv: ["pi"] }] });
	const look = w.make(main);
	await look.start();
	assert.equal(w.sent.length, 1);
	assert.match(w.sent[0]!.text, /Still running in their panes, watched by Straw Boss.*runner \(pane wA:p7\)/);
	assert.match(w.sent[0]!.text, /someone else in pane wB:p3, not offered while that pi runs: doc-fix/);
	assert.doesNotMatch(w.sent[0]!.text, /subagent_resume \{/);
	w.clock.advance(MIN);
	await look.poll();
	assert.equal(w.sent.length, 1, "each listed once");
	w.herdr.panes = w.herdr.panes.filter((p) => p.pane_id === "wA:p1");
	writeFileSync(`${a.session}.exit`, JSON.stringify({ type: "done" }));
	await look.poll();
	assert.equal(w.sent.length, 2);
	assert.match(w.sent[1]!.text, /Finished while you were away[\s\S]*runner/);
	assert.doesNotMatch(w.sent[1]!.text, /doc-fix/, "the foreign run waits for two looks");
	w.clock.advance(MIN);
	await look.poll();
	assert.equal(w.sent.length, 3);
	assert.match(w.sent[2]!.text, /- doc-fix .*its pi is gone/);
	assert.equal(w.herdr.closed.length, 0, "nothing was closed");
	w.close();
});

test("offers are held while the park waits, and come after the unpark", async () => {
	const w = world(), main = w.mainFile("aaaa0004");
	w.run("aaaa0004", "r4", "api-worker");
	const park = join(w.dir, "artifacts", "aaaa0004", "straw-boss-park.json");
	writeFileSync(park, JSON.stringify({ v: 1, parked: [{ id: "px", name: "other", session: "/s/other.jsonl", at: "t" }] }));
	const look = w.make(main);
	await look.start();
	w.clock.advance(MIN);
	await look.poll();
	assert.equal(w.sent.length, 0);
	assert.match(w.told.join("\n"), /1 stopped subagent run of this main wait for \/boss unpark/);
	writeFileSync(park, JSON.stringify({ v: 1, parked: [{ id: "px", name: "other", session: "/s/other.jsonl", at: "t", asked: "t2" }] }));
	await look.poll();
	assert.equal(w.sent.length, 1);
	assert.match(w.sent[0]!.text, /api-worker/);
	w.close();
});

test("after a rotation the successor is told of its predecessor's runs, and the record is written in the predecessor's folder", async () => {
	const w = world(), pred = w.mainFile("aaaa0005"), succ = w.mainFile("aaaa0006");
	w.record(pred, "aaaa0006");
	w.run("aaaa0005", "r5", "api-worker");
	const look = w.make(succ);
	await look.start();
	w.clock.advance(MIN);
	await look.poll();
	assert.equal(w.sent.length, 1);
	assert.equal(readRecord(pred).runs.r5?.state, "offered");
	assert.equal(readRecord(pred).runs.r5?.to, "aaaa0006");
	assert.equal(readRecord(succ).runs.r5, undefined);
	w.close();
});

test("nothing runs off sb's host, and a send that throws is warned once and not repeated", async () => {
	const w = world(), main = w.mainFile("aaaa0007");
	w.run("aaaa0007", "r7", "api-worker");
	const off = w.make(main, { active: () => false });
	await off.start();
	w.clock.advance(MIN);
	await off.poll();
	assert.equal(w.sent.length + w.told.length, 0);
	const broken = w.make(main, { deliver: () => { throw new Error("session replaced"); } });
	await broken.start();
	w.clock.advance(MIN);
	await broken.poll();
	w.run("aaaa0007", "r8", "second");
	w.clock.advance(MIN);
	await broken.poll();
	assert.equal(w.told.filter((t) => /could not tell/.test(t)).length, 1);
	assert.equal(readRecord(main).runs.r7?.state, "offered", "the record was written first");
	w.close();
});

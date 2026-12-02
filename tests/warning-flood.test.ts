import assert from "node:assert/strict";
import { test } from "node:test";
import type { Channel } from "../src/state.ts";
import { secretDir, writeRecord } from "../src/server/record.ts";
import { fakeClock } from "./fake-clock.ts";
import { World } from "./fakes.ts";
import { ServerWorld } from "./server-world.ts";

const since = new Date(2026, 11, 2, 0, 2).getTime(), key = "sb-transport";

test("repeated background list and connection failures each speak once; a command still gets its error and a good list clears both", async () => {
	const w = new World(), clock = fakeClock(since), register = w.broker.register.bind(w.broker);
	let failure: string | undefined;
	w.broker.register = (peer, registration) => register(peer, { ...registration, onReady(channel) {
		const c = channel as Channel;
		registration.onReady({ ...c, listSessions: async () => { if (failure) throw new Error(failure); return c.listSessions(); } });
	} });
	const run = w.herdr.runFor("wA:p1"); let herdrDown = false;
	const a = w.agent({ id: "a", pane: "wA:p1", tab: "wA:t1", ui: true, deps: { now: clock.now, run: async args => {
		if (herdrDown && args.join(" ") === "workspace list") throw new Error("herdr workspace.list failed: timeout no answer within 5000 ms");
		return run(args);
	} } });
	try {
		await a.start();
		const tab = [...a.regs.values()].find(reg => reg.namespace.startsWith("straw-boss/tab/"))!;
		const event = (type: string) => tab.onEvent({ type, fromSessionId: "a", payload: { type: "claim" } });
		a.notices.length = 0;
		failure = "List sessions timeout";
		for (let n = 0; n < 9; n++) event(n % 2 ? "message" : "state");
		await w.quiet();
		assert.equal(a.notices.length, 1, JSON.stringify(a.notices));
		assert.match(a.statuses.get(key)!, /session list slow ×9 since 00:02/);
		clock.advance(60_000);
		failure = "Intercom is not connected";
		event("state"); event("state"); await w.quiet();
		assert.equal(a.notices.length, 2);
		assert.match(a.statuses.get(key)!, /session list slow ×9 since 00:02.*intercom down ×2 since 00:03/);
		await a.command("status");
		assert.deepEqual(a.notices.slice(2), [{ text: failure, level: "error" }]);
		failure = undefined;
		event("state"); event("state"); await w.quiet();
		assert.deepEqual(a.notices.slice(3).map(n => n.text).sort(), ["Straw Boss: intercom is connected again", "Straw Boss: the session list answers again"]);
		assert.equal(a.statuses.get(key), undefined);
		herdrDown = true;
		event("state"); event("state"); await w.quiet();
		assert.match(a.statuses.get(key)!, /Herdr unavailable ×2/);
		herdrDown = false;
		event("state"); await w.quiet();
		assert.equal(a.statuses.get(key), undefined);
		assert.deepEqual(a.notices.slice(5).map(n => n.text), ["Straw Boss: Herdr did not answer the workspace list.", "Straw Boss: Herdr lists workspaces again"]);
	} finally { await w.stopAll(); }
});

test("server looks defer the full current remedy until three minutes; /boss server gives it immediately", async t => {
	const sw = new ServerWorld(), w = new World(), clock = fakeClock(since);
	try {
		secretDir(sw.slot.dir); sw.live.add(7);
		writeRecord(sw.slot, { pid: 7, started: "T-7", version: "0.44.0", herdr: sw.slot.herdr, mode: "detached", desk: false, intercom: { transport: "default" }, log: "l", socket: `${sw.slot.dir}/absent.sock`, secret: "s".repeat(64), intercomId: "sb-server-00000000" });
		// Drive each periodic look ourselves, and await the actual probe before changing its clock or socket.
		const adoptMs = 1_900_000_001, real = globalThis.setInterval;
		let tick: () => void = () => assert.fail("no look armed"), looking: Promise<void> | undefined;
		t.mock.method(globalThis, "setInterval", (fn: () => void, ms: number, ...args: unknown[]) => {
			if (ms === adoptMs) tick = fn;
			return real(fn, ms, ...args);
		});
		const deps = sw.server({ startOf: () => "T-7" });
		const a = w.agent({ id: "a", pane: "wA:p1", tab: "wA:t1", ui: true, env: { HOME: sw.env.HOME! }, deps: { version: "0.44.0", now: clock.now, stateDir: sw.stateDir, adoptMs, server: { ...deps, track: done => { deps.track(done); looking = done; } } } });
		await a.start();
		await looking;
		const next = async () => { for (let n = 0; n < 4; n++) { tick(); await looking; } };
		await next();
		const server = () => a.notices.map(n => n.text).filter(text => text.includes("sb server"));
		assert.deepEqual(server(), ["Straw Boss: the sb server is slow to answer (pid 7); retrying quietly."]);
		clock.advance(179_999); await next();
		assert.equal(server().length, 1);
		await a.command("server"); assert.match(server()[1]!, /kill 7.*\/boss server/);
		clock.advance(1); await next();
		assert.equal(server().length, 3); assert.match(server()[2]!, /kill 7.*\/boss server/);
		await sw.start({ version: "0.44.0" }); await next();
		assert.equal(server()[3], "Straw Boss: the sb server answers again");
		assert.equal(server().length, 4);
		assert.equal(a.statuses.get(key), undefined);
	} finally { await w.stopAll(); await sw.close(); }
});

test("a flapping problem speaks once: a relapse within ten minutes of its recovery stays in the footer, and speaks again only after three minutes down", async () => {
	const { paneWarnings } = await import("../src/pane-warnings.ts");
	const clock = fakeClock(since), notes: string[] = [], statuses = new Map<string, string | undefined>();
	const warn = paneWarnings({ notify: (text: string) => void notes.push(text), setStatus: (k: string, v: string | undefined) => void statuses.set(k, v) }, clock.now);
	for (let n = 0; n < 5; n++) { warn.server(51289, "remedy", false); clock.advance(5_000); warn.recovered("server"); clock.advance(5_000); }
	assert.deepEqual(notes, ["Straw Boss: the sb server is slow to answer (pid 51289); retrying quietly.", "Straw Boss: the sb server answers again"]);
	warn.server(51289, "remedy", false);
	assert.match(statuses.get(key)!, /server slow ×1/);
	clock.advance(180_000); warn.server(51289, "remedy", false);
	assert.equal(notes.length, 4, JSON.stringify(notes));
	assert.match(notes[2]!, /slow to answer/); assert.equal(notes[3], "Straw Boss: remedy");
	warn.recovered("server");
	assert.equal(notes[4], "Straw Boss: the sb server answers again");
	clock.advance(60_000); warn.server(51289, "remedy", false);
	assert.equal(notes.length, 5, "a relapse inside ten minutes of a loud recovery stays quiet too");
	warn.recovered("server"); clock.advance(600_001);
	warn.server(51289, "remedy", false);
	assert.equal(notes.length, 6, "ten quiet minutes later a new episode speaks again");
});

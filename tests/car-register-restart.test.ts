import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { carsReply, startCars } from "../src/server/carops.ts";
import { slotOf } from "../src/server/record.ts";
import { createCarClient } from "../src/traincar.ts";
import { StubClient } from "./intercom-fakes.ts";

const id = "work-on", pid = 79804, pane = "wA:p1";
const row = (paneId: string) => ({ id, herdrLocation: { status: "resolved", paneId } });

// A pi that outlived its sb server: verify sees its old secret refused and registers its original pid in its original pane.
async function registered(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "sb-car-restart-")), stops: (() => void)[] = [];
	t.after(() => { for (const stop of stops) stop(); rmSync(dir, { recursive: true, force: true }); });
	const broker = new StubClient(), seen: { foreground: number[]; started?: string; pending?: string } = { foreground: [pid], started: "start-pi" };
	broker.sessions = [row(pane)];
	const cars = startCars({ slot: slotOf(dir), stops, client: () => broker, now: Date.now, startOf: () => seen.started, pendingStart: async () => seen.pending, log: () => {},
		run: async (args) => {
			if (args.join(" ") === "pane list") return JSON.stringify({ result: { panes: [pane, "wA:p2"].map((pane_id) => ({ pane_id, tokens: { sb_role: "main" } })) } });
			assert.equal(args[1], "process-info");
			return JSON.stringify({ result: { process_info: { foreground_processes: seen.foreground.map((pid) => ({ pid })) } } });
		},
	});
	const held = new Map([[`${id}|${pid}`, "old-server-secret"]]);
	const pi = createCarClient({ call: async (r) => carsReply(cars, { ...r, cmd: String(r.cmd) }), session: () => id, pane: () => pane, pid, started: () => "start-pi", held });
	assert.equal(await pi.verify(), true);
	assert.notEqual(await pi.ensure(), "old-server-secret");
	return { broker, pi, seen };
}

test("the same registered pi can read its restart list when the first broker list omits it", async (t) => {
	const { broker, pi } = await registered(t);
	let reads = 0;
	broker.listSessions = async () => ++reads === 1 ? [{ id: "another-main" }] : [row(pane)];
	assert.equal(await pi.restart(), undefined, "the session has no slips to resend");
	assert.equal(reads, 2);
});

test("a missing session on both reads stays refused; its registration alone proves nothing", async (t) => {
	const { broker, pi } = await registered(t);
	let reads = 0;
	broker.listSessions = async () => (++reads, []);
	await assert.rejects(pi.restart(), /cannot locate.*try again in a minute/i);
	assert.equal(reads, 2);
});

test("an empty foreground reading is unknown, not evidence the pi moved", async (t) => {
	const { broker, pi, seen } = await registered(t);
	let reads = 0;
	broker.listSessions = async () => { seen.foreground = ++reads === 1 ? [] : [pid]; return [row(pane)]; };
	assert.equal(await pi.restart(), undefined);
	assert.equal(reads, 2);
	broker.listSessions = async () => [row(pane)];
	seen.foreground = [];
	await assert.rejects(pi.restart(), /cannot verify the foreground.*try again in a minute/i);
});

test("a session returning to the broker list must still have the same pane and process", async (t) => {
	const { broker, pi, seen } = await registered(t);
	for (const [where, foreground, started] of [["wA:p2", [pid], "start-pi"], [pane, [444], "start-pi"], [pane, [pid], "later-start"]] as const) {
		seen.foreground = [...foreground]; seen.started = started;
		for (const firstMissing of [false, true]) {
			let reads = 0;
			broker.listSessions = async () => ++reads === 1 && firstMissing ? [] : [row(where)];
			await assert.rejects(pi.restart(), /is not the process that registered/);
			assert.equal(reads, firstMissing ? 2 : 1, "a positive mismatch is final");
		}
	}
	seen.started = undefined;
	await assert.rejects(pi.restart(), /cannot verify when pid .* started/);
	seen.pending = "start-pi";
	assert.equal(await pi.restart(), undefined, "a cold start-time cache is not a change of process");
});

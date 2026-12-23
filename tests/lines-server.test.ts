import assert from "node:assert/strict";
import { test } from "node:test";
import { lineOf } from "../src/lines.ts";
import { runTurn } from "../src/server/turncli.ts";
import { SESSION_PID } from "../src/turnmark.ts";
import { StubClient } from "./intercom-fakes.ts";
import { ServerWorld, sleep, until } from "./server-world.ts";

// The sb server's look at the resource lines, in a running server: on the tick it has for Herdr, over its own intercom connection. What it says, and when, is in tests/linewatch.test.ts.

test("a running server wakes the session whose turn came, under kind=line_notice, once, also across a restart of the server; the baton passed while it was down", async (t) => {
	const sw = new ServerWorld();
	t.after(() => sw.close());
	const client = () => Object.assign(new StubClient(), { deliver: { delivered: true, delivery: "socket_delivered" as const }, sessions: [{ id: "A", name: "a-main", pid: process.pid }, { id: "B", name: "b-main", pid: process.pid }] }), first = client();
	const cli = (session: string) => async (...argv: string[]) => { const out: string[] = []; await runTurn(argv, { stateDir: sw.stateDir, env: { ...sw.env, PI_INTERCOM_SESSION_ID: session, [SESSION_PID]: String(process.pid) }, out: (x) => void out.push(x), err: (x) => void out.push(x) }); return out.join(""); }, a = cli("A"), b = cli("B");
	const turns = (c: StubClient) => c.sent.filter((m) => m.text.includes("kind=line_notice")), JOIN = ["join", "--line", "box2", "--est", "10-20m", "--what"];
	const run = await sw.start({ client: first });
	await until(() => run.handle, "the server");
	await a(...JOIN, "uat");
	await a("start");
	await b(...JOIN, "smoke");
	await sleep(200);
	assert.deepEqual(turns(first), [], "waiting is no news, and the one that joined a free line was told by its own call");
	await a("end");
	await until(() => turns(first).length, "the wake");
	assert.equal(turns(first)[0]!.to, "B");
	assert.match(turns(first)[0]!.text, /^\[straw net from="straw boss" [^\]]*kind=line_notice [^\]]*\] sb: your turn on box2 is here: «smoke»[^]*cli\.\w+'? turn start [0-9a-f]{8}`/);
	assert.equal(turns(first)[0]!.noWake, undefined);
	await until(() => lineOf(sw.stateDir, "box2", {}).look().holders[0]?.entry?.told, "the mark");
	await run.handle.shutdown(0);
	await b("start");
	await a(...JOIN, "uat again");
	await b("end");
	assert.match(await a("start"), /«uat again» has the turn on box2/, "with no server at all");
	await b(...JOIN, "last");
	const second = client();
	await sw.start({ client: second });
	await sleep(200);
	assert.deepEqual([turns(first).length, turns(second).length], [1, 0]);
	await a("end");
	await until(() => turns(second).length, "the wake of the new server");
	assert.equal(turns(second)[0]!.to, "B");
});

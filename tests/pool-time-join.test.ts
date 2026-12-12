import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { bindOp } from "@weihung1017/work-store/rules";
import { poolKey, readItems, storeOf } from "../src/pool/store.ts";
import { World } from "./fakes.ts";
import { attachLedger } from "./ledger-fake.ts";
import { repos } from "./topic-fixture.ts";

const now = Date.parse("2026-01-02T03:04:05Z"), minute = 60_000;
const iso = (minutes: number) => new Date(now + minutes * minute).toISOString();

test("bound project: follow the todo result through a mixed move, one ticket at exactly 24h, a shared slip and replay", async t => {
	const w = new World(), { sb, wt } = repos(), store = storeOf(sb), key = poolKey(sb).key;
	t.after(() => w.stopAll());
	store.init({ root: sb }); store.setBinding({ source: "linear", targets: ["APP"] });
	await w.tower("tower-wA", "wA:t9", "wA:p9").start();
	const a = w.agent({ id: "poster", pane: "wA:p1", tab: "wA:t1", deps: { now: () => now } });
	a.cwd = wt; a.file = join(w.stateDir, `date_${a.id}.jsonl`);
	const ledger = attachLedger(a, join(w.stateDir, "moves"));
	await a.start(); await a.promote(); await a.run();
	const creates: string[] = [];
	a.on("teamwork:create", value => {
		const req = value as { item: string; out?: unknown };
		creates.push(req.item);
		req.out = Promise.resolve().then(() => {
			store.transactSteps(req.item, "sync", [r => bindOp(r, { id: "APP-1", source: "linear", target: "APP", cache: { type: "unstarted" } }, store.info()!, now)]);
			return { ticket: "APP-1" };
		});
	});
	const input = { action: "create", tasks: [45, 1440].map(minutes => ({ subject: `private ${minutes}`, metadata: { until: iso(minutes) } })) };
	const created = await a.tool("todo", input);
	const event = await a.fireChained("tool_result", { toolName: "todo", toolCallId: "create", input, ...created, isError: false });
	const text = (event.content as { text: string }[]).map(c => c.text).join("\n");
	const move = /todo (\{[^}]*"action":"move"[^}]*\})/.exec(text), post = /pool (\{[^}]*"action":"post"[^}]*\})/.exec(text);
	assert.ok(move && post, `expected actionable move and post advice for a bound project: ${text}`);
	const call = JSON.parse(move[1]!);
	assert.deepEqual(call, { action: "move", ids: [1, 2], to: "pool" });
	assert.deepEqual(creates, []);
	const follow = async () => {
		const moved = await a.call("todo", call);
		assert.equal(moved.isError, false);
		const { movePath } = moved.result.details as { movePath: string };
		return a.call("pool", { ...JSON.parse(post[1]!), move: movePath });
	};
	const posted = await follow();
	assert.equal(posted.isError, false);
	const { items: [short, long] } = posted.result.details as { items: [string, string] };
	assert.deepEqual(creates, [long]);
	assert.equal(store.get(long)?.remote?.id, "APP-1");
	const head = "a".repeat(40);
	const slip = await a.call("call_tower", { why: "shared", reply: false, message: `car: parser | tickets: ${short} | branch: fix/parser | head: ${head} | coordinator: ${a.id}` });
	assert.equal(slip.isError, false);
	assert.deepEqual(store.get(short)?.local.cars, [head]);
	assert.deepEqual((await follow()).result.details, { items: [] });
	await a.fire("agent_end");
	const items = readItems(w.stateDir, key);
	assert.equal(items.length, 2);
	for (const [i, id] of [short, long].entries()) {
		const it = items.find(x => x.id === id)!, source = ledger.state.tasks[i]!;
		assert.equal(source.status, "deleted"); assert.equal(it.movedUid, source.uid);
		assert.equal(it.until, Date.parse(String(source.metadata?.until)));
	}
	assert.deepEqual(creates, [long]);
});

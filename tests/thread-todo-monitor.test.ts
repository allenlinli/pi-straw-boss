import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import todoMonitor from "pi-todo-monitor";
import { HOLD_MS } from "../src/server/threads.ts";
import { monitorLink, monitorSource } from "../src/transfer/monitor.ts";
import { pair, text } from "./thread-monitor-rig.ts";

// A separate test process keeps the two extensions that own MonitorCreate off each other's buses.
for (const code of [0, 7]) for (const onDone of [false, true]) {
	test(`pi-todo-monitor: thread_wait sees exit ${code} before settlement, onDone=${onDone}`, async t => {
		const s = pair(), w = await s.child("worker", { provider: todoMonitor });
		t.after(() => w.emit("session_shutdown"));
		const source = monitorSource(w.pi, "rotate", w.ctx.sessionManager.getSessionId());
		assert.equal(source.probe(true).active, false);
		const finished = Promise.withResolvers<unknown>(), starts: unknown[] = [];
		// The real runner and its observer are unref'd. Keep the process alive only until the event or this deadline.
		const deadline = setTimeout(() => finished.reject(new Error("Missing monitor:finished")), 60_000);
		t.after(() => clearTimeout(deadline));
		w.events.on("monitor:started", event => starts.push(event));
		w.events.on("monitor:finished", finished.resolve);
		w.hooks.duringHold = async () => { await finished.promise; };
		const file = `once-${code}-${onDone}`;
		const created = await w.run("MonitorCreate", { command: `printf x >> "$TMPDIR/${file}"; exit ${code}`, ...(onDone && { onDone: "check the receipt" }) });
		assert.match(text(created), /Monitor #1 started/);
		const { waitId } = created.details;
		assert.ok(typeof waitId === "string" && monitorLink(waitId));
		assert.equal(source.probe(true).active, true);
		s.post("worker", "review");
		const before = s.read(), result = await w.wait();
		assert.equal(s.clock.elapsed(), HOLD_MS);
		assert.equal(starts.length, 1);
		assert.partialDeepStrictEqual(starts[0], { monitorId: "1", waitId });
		assert.partialDeepStrictEqual(await finished.promise, { monitorId: "1", waitId, exitCode: code });
		assert.deepEqual(result.details.monitors, [{ monitorId: "1", status: code ? "error" : "completed", exitCode: code }]);
		assert.deepEqual(s.read(), before);
		assert.deepEqual(w.sent, []);
		await w.settle();
		assert.equal(w.sent.length, Number(onDone));
		if (onDone) assert.match(JSON.stringify(w.sent[0]), new RegExp(`exitCode=${code}`));
		assert.equal(readFileSync(join(tmpdir(), file), "utf8"), "x");
	});
}

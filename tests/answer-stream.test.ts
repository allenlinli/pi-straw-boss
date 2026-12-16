import assert from "node:assert/strict";
import http from "node:http";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { waitForB } from "./answer-stream.ts";

const hello = 'event: hello\ndata: {"stream":"x"}\n\n', ping = "event: ping\ndata: \n\n";
const frame = (...units: unknown[]) => `data: ${JSON.stringify({ bases: [{ tabs: [{ units }] }] })}\n\n`;
const cached = frame({ key: "B", pending: { answer: { dialog: "d1" } } }), absent = frame({ key: "A" }), cleared = frame({ key: "B" });

// Drive headers, chunks and time independently. The end-to-end test uses the real GUI and HTTP client.
function stream(t: TestContext) {
	t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
	t.mock.method(performance, "now", () => Date.now());
	const clear = t.mock.method(globalThis, "clearTimeout");
	const req = new PassThrough(), res = Object.assign(new PassThrough(), { statusCode: 200 });
	const get = t.mock.method(http, "get", (_url: string, receive: (body: typeof res) => void) => req.once("response", receive));
	const result = waitForB("http://127.0.0.1/", "B to clear", (b) => !b?.pending);
	const connect = () => req.emit("response", res), data = (chunk: string) => res.emit("data", chunk);
	const clean = () => {
		assert.equal(req.destroyed, true, "released the request");
		assert.equal(res.listenerCount("data"), 0, "stopped reading");
		assert.equal(get.mock.callCount(), 1, "one GET for the whole wait");
		assert.equal(clear.mock.callCount(), 1, "cleared the deadline once");
	};
	return { req, res, result, connect, data, clean };
}

test("a cached pending dialog and a missing B are not closure: read on to the delayed clear on the same stream", async (t) => {
	const s = stream(t);
	s.connect();
	s.data(hello + cached);
	assert.equal(s.req.destroyed, false, "keep listening after the stale reading");
	t.mock.timers.tick(2999);
	s.data(ping + absent + cleared.slice(0, -1));
	assert.equal(s.req.destroyed, false, "neither an absent B nor a partial frame suffices");
	s.data("\n");
	assert.deepEqual(await s.result, { key: "B" });
	s.clean();
});

test("a snapshot without B cannot satisfy the closed-dialog check", async (t) => {
	const s = stream(t);
	s.connect();
	s.data(absent);
	assert.equal(s.req.destroyed, false);
	s.data(cleared);
	assert.deepEqual(await s.result, { key: "B" });
	s.clean();
});

test("coalesced stale and fresh snapshots are both read, in order", async (t) => {
	const s = stream(t);
	s.connect();
	s.data(hello + cached + cleared);
	s.clean();
	assert.deepEqual(await s.result, { key: "B" });
});

for (const phase of ["connecting", "reading"] as const) test(`the same 3000 ms deadline expires while ${phase}`, async (t) => {
	const s = stream(t);
	t.mock.timers.tick(2000);
	if (phase === "reading") {
		s.connect();
		s.data(hello + cached + ping + absent);
	}
	t.mock.timers.tick(999);
	assert.equal(s.req.destroyed, false);
	t.mock.timers.tick(1);
	s.clean();
	await assert.rejects(s.result, /Timed out waiting for B to clear/);
});

test("a clear delivered after the deadline but before the delayed timeout callback is too late", async (t) => {
	const s = stream(t);
	s.connect();
	t.mock.timers.setTime(3001);
	s.data(cleared);
	await assert.rejects(s.result, /Timed out waiting for B to clear/);
	s.clean();
});

for (const event of ["end", "close", "error", "request error", "bad JSON"] as const) test(`no match before ${event}: reject and clean up`, async (t) => {
	const s = stream(t);
	const rejected = assert.rejects(s.result, event === "bad JSON" ? SyntaxError : /closed|failed/);
	if (event === "request error") s.req.emit("error", new Error("connection failed"));
	else {
		s.connect();
		s.data(hello);
		if (event === "bad JSON") s.data("data: {\n\n");
		else s.res.emit(event, new Error("stream failed"));
	}
	s.clean();
	await rejected;
});

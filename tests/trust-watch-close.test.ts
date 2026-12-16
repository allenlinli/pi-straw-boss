import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import { get } from "node:http";
import { syncBuiltinESMExports } from "node:module";
import { homedir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { startGui } from "../src/gui.ts";
import { readRequest, requestFile, writeAtomic } from "../src/trust/files.ts";
import { digestOf } from "../src/trust/found.ts";
import { createTrustServe } from "../src/trust/serve.ts";
import { fakeClock } from "./fake-clock.ts";
import { bundle } from "./gui-fakes.ts";
import { until } from "./server-world.ts";

// Replay the macOS close measured during an answer, without actually stalling the test process.
// Limit the platform and fs overrides to the synchronous watch registration, even on other hosts.
function darwin(dir: string) {
	const trust = createTrustServe({ dir, herdr: "test", world: async () => ({ panes: [], workspaces: [] }) });
	const clock = fakeClock(), native: string[] = [];
	function watch(poke: () => void) {
		const platform = process.platform, original = fs.watch;
		try {
			Object.defineProperty(process, "platform", { value: "darwin" });
			fs.watch = ((path: fs.PathLike) => {
				native.push(String(path));
				return Object.assign(new EventEmitter(), { close: () => clock.advance(10_113) });
			}) as typeof fs.watch;
			syncBuiltinESMExports();
			return trust.watch(poke);
		} finally {
			Object.defineProperty(process, "platform", { value: platform });
			fs.watch = original;
			syncBuiltinESMExports();
		}
	}
	return { watch, answer: trust.answer, clock, native };
}

test("the last GUI stream can disconnect on macOS without blocking a pending answer past its deadline", async t => {
	const trust = darwin(join(homedir(), "close-trust"));
	const gui = await startGui({ dir: bundle, trust, read: async () => ({ bases: [] }) });
	t.after(() => gui.stop());
	const page = get(gui.url + "events", res => res.resume());
	page.on("error", () => {});
	t.after(() => { page.destroy(); });
	await until(() => gui.pages() === 1, "page attached");
	page.destroy();
	await until(() => gui.pages() === 0, "last page disconnected");
	assert.ok(trust.clock.elapsed() < 8000, `disconnect blocked the answer for ${trust.clock.elapsed()} ms`);
	assert.deepEqual(trust.native, [], "deferring a native directory close would still block the server");
});

test("the macOS watch sees the first atomic write and a replacement, then releases even during a stat", async t => {
	const dir = fs.mkdtempSync(join(homedir(), "rename-trust-")), trust = darwin(dir);
	const id = "00000000-0000-4000-8000-000000000001", seen: string[] = [];
	const put = (cwd: string) => writeAtomic(dir, requestFile(id), { version: 1, id, pid: process.pid, herdr: "test", pane: "p", role: "member", cwd, at: 1, found: [], digest: digestOf(cwd, []) });
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
	const stats = t.mock.method(fs, "lstat");
	syncBuiltinESMExports();
	t.after(() => { stats.mock.restore(); syncBuiltinESMExports(); });
	const settle = async () => {
		while (process.getActiveResourcesInfo().some(r => r.startsWith("FSReq"))) await new Promise<void>(resolve => setImmediate(resolve));
	};
	const stop = trust.watch(() => seen.push(readRequest(dir, id)?.cwd ?? "gone"));
	t.after(stop);
	put("/first"); // No turn between registration and the rename.
	fs.utimesSync(dir, 1, 1); // The next rename must change the timestamp even on a coarse file system.
	t.mock.timers.tick(250);
	await settle();
	assert.deepEqual(seen, ["/first"]);
	put("/replacement");
	t.mock.timers.tick(250);
	await settle();
	assert.deepEqual(seen, ["/first", "/replacement"]);
	put("/late");
	fs.utimesSync(dir, 2, 2);
	const before = stats.mock.callCount();
	t.mock.timers.tick(250);
	stop();
	const calls = stats.mock.callCount();
	assert.equal(calls, before + 1, "one stat in flight at close");
	await settle();
	t.mock.timers.tick(1000);
	await settle();
	assert.equal(stats.mock.callCount(), calls, "no more stats after close");
	assert.deepEqual(seen, ["/first", "/replacement"], "no late poke");
});

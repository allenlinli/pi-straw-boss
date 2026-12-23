import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import { protectedSet } from "../src/server/procs.ts";
import { callControl } from "../src/server/socket.ts";
import { ServerWorld } from "./server-world.ts";

test("pane protection is bounded, keeps listing order and finishes other reads while the first pane is slow", async () => {
	const root = mkdtempSync(join(tmpdir(), "sb-protect-"));
	const panes = Array.from({ length: 71 }, (_, i) => ({ pane_id: `p${i}` }));
	let release!: () => void;
	const held = new Promise<void>(done => { release = done; });
	const asked: string[] = [];
	let active = 0, peak = 0;
	const pending = protectedSet([], {
		stateDir: root, agentDir: root, self: 99, run: async () => JSON.stringify({ result: { panes } }),
		readProcesses: async pane => {
			asked.push(pane);
			peak = Math.max(peak, ++active);
			try {
				if (pane === "p0") await held;
				if (pane === "p1") throw new Error("gone");
				if (pane === "p2") return undefined;
				const i = Number(pane.slice(1));
				return { shell_pid: 100 + i, foreground_processes: [{ pid: 200 + i }] };
			} finally { active--; }
		},
	});
	await nextTurn(); // all unheld reads resolve in microtasks, no I/O
	const beforeRelease = asked.slice();
	release();
	const found = await pending;
	assert.deepEqual(beforeRelease, panes.map(p => p.pane_id));
	assert.ok(peak > 1 && peak <= 8, `peak: ${peak}`);
	assert.deepEqual(found.slice(1), panes.flatMap(({ pane_id }, i) => i === 1 || i === 2 ? [] : [
		{ pid: 100 + i, why: "pane" }, { pid: 200 + i, why: "pane-foreground", pane: pane_id },
	]));
});

test("procs-hello uses the server's socket client and still refuses a shell beyond a missing pane", async t => {
	const world = new ServerWorld(), seen: string[] = [];
	t.after(() => world.close());
	const { handle } = await world.start({
		gui: false,
		herdr: { events: () => () => {}, call: async (method, params) => {
			if (method === "pane.list") return { panes: [{ pane_id: "gone" }, { pane_id: "here" }] };
			if (method === "pane.process_info") {
				seen.push(String(params.pane_id));
				if (params.pane_id === "gone") throw new Error("closed");
				return { process_info: { shell_pid: 123 } };
			}
			return { workspaces: [] };
		} },
		procs: { read: async () => [{ pid: 123, ppid: 1, pgid: 123, uid: process.getuid?.() ?? 501, comm: "node", started: "t123", cpu: 0, zombie: false }] },
	});
	assert.ok(await handle.ready);
	const { reply } = await callControl(handle.endpoint, world.record()!.secret, { cmd: "procs-hello", pid: 123, started: "t123" });
	assert.deepEqual(seen, ["gone", "here"]);
	assert.equal(reply?.refused, true);
	assert.match(reply?.error ?? "", /protected \(pane\)/);
});

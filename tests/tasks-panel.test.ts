import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
// @ts-expect-error The Herdr plugin is standalone JavaScript, not part of the TypeScript build.
import * as actions from "../herdr-plugin/tasks.mjs";

const { contextPane, panelOrigin, toggle } = actions;
const manifest = readFileSync(new URL("../herdr-plugin/herdr-plugin.toml", import.meta.url), "utf8");

test("Herdr offers Toggle Tasks on Unix and Windows with a native split entrypoint on each", () => {
	assert.match(manifest, /\[\[actions\]\]\nid = "tasks"\ntitle = "Toggle Tasks"\ncontexts = \["global"\]\nplatforms = \["macos", "linux"\]\ncommand = \["\/bin\/bash", "run\.sh", "tasks\.mjs"\]/);
	assert.match(manifest, /\[\[actions\]\]\nid = "tasks-windows"\ntitle = "Toggle Tasks"\ncontexts = \["global"\]\nplatforms = \["windows"\]\ncommand = \["node", "tasks\.mjs"\]/);
	assert.match(manifest, /\[\[panes\]\]\nid = "tasks-panel"[\s\S]+?command = \["\/bin\/bash", "run\.sh", "tasks-view\.mjs"\]/);
	assert.match(manifest, /\[\[panes\]\]\nid = "tasks-panel-windows"[\s\S]+?command = \["node", "tasks-view\.mjs"\]/);
});

const plugin = "wayne930242.straw-boss";
const A = "00000000-0000-0000-0000-000000000001", B = "00000000-0000-0000-0000-000000000002";

interface Pane {
	pane_id: string;
	tab_id: string;
	workspace_id: string;
	terminal_id: string;
	focused?: boolean;
	agent?: string;
	agent_session?: { value: string };
	tokens?: Record<string, string>;
}
function fakeHerdr({ failMove = false, removeSibling = false } = {}) {
	const a: Pane = { pane_id: "w1:p1", terminal_id: "t1", workspace_id: "w1", tab_id: "w1:t1", agent: "pi", focused: true, agent_session: { value: `s_${A}.jsonl` } };
	const b: Pane = { pane_id: "w1:p2", terminal_id: "t2", workspace_id: "w1", tab_id: "w1:t2", agent: "pi", agent_session: { value: `s_${B}.jsonl` } };
	const shell: Pane = { pane_id: "w1:p3", terminal_id: "t3", workspace_id: "w1", tab_id: "w1:t1" };
	const panes = [a, b, shell], calls: [string, Record<string, unknown>][] = [], origins = new Map<string, Pane>();
	let n = 3;
	const call = async (method: string, params: Record<string, unknown>) => {
		calls.push([method, params]);
		const pane = panes.find(p => p.pane_id === params.pane_id);
		switch (method) {
			case "pane.list": return { panes: [...panes] };
			case "pane.get": if (pane) return { pane }; else throw Object.assign(new Error("missing"), { code: "pane_not_found" });
			case "plugin.pane.open": {
				const originId = (params.env as { SB_TASKS_ORIGIN_PANE: string }).SB_TASKS_ORIGIN_PANE;
				const origin = panes.find(p => p.pane_id === originId)!;
				const made = { pane_id: `w1:p${++n}`, terminal_id: `t${n}`, workspace_id: "w1", tab_id: `w1:t${n}` };
				origins.set(made.pane_id, origin);
				panes.push(made);
				return { plugin_pane: { plugin_id: params.plugin_id, entrypoint: params.entrypoint, pane: { ...made } } };
			}
			case "pane.move": {
				assert.ok(pane);
				if (failMove) return { move_result: { changed: false, reason: "zoomed_tab" } };
				if (removeSibling) panes.splice(panes.indexOf(shell), 1); // external layout mutation before the move is applied
				const origin = origins.get(pane.pane_id)!;
				assert.deepEqual(params.destination, { type: "tab", tab_id: origin.tab_id, target_pane_id: origin.pane_id, split: "right", ratio: 0.7 });
				pane.tab_id = origin.tab_id;
				return { move_result: { changed: true, pane } };
			}
			case "pane.report_metadata": {
				assert.ok(pane);
				pane.tokens = params.tokens as Record<string, string>;
				return {};
			}
			case "plugin.pane.close": {
				assert.ok(pane && origins.has(pane.pane_id), "close must target a panel opened by this plugin");
				panes.splice(panes.indexOf(pane), 1);
				return {};
			}
			default: throw new Error(`unexpected Herdr method ${method}`);
		}
	};
	return { a, b, shell, panes, calls, call };
}

test("overlapping same-origin presses queue, then open and close exactly one panel", async (t) => {
	const { call, a, panes, calls } = fakeHerdr();
	const dir = mkdtempSync(join(tmpdir(), "sb-tasks-press-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const opening = Promise.withResolvers<void>(), allowOpen = Promise.withResolvers<void>();
	const waiting = Promise.withResolvers<void>(), retry = Promise.withResolvers<void>();
	const lock = actions.toggleLock?.(dir, "test-instance", () => { waiting.resolve(); return retry.promise; });
	const gated = async (method: string, params: Record<string, unknown>) => {
		if (method === "plugin.pane.open") { opening.resolve(); await allowOpen.promise; }
		return call(method, params);
	};
	const first = toggle({ call: gated, plugin, target: a.pane_id, lock });
	await opening.promise;
	const second = toggle({ call, plugin, target: a.pane_id, lock });
	let queued;
	try {
		queued = await Promise.race([waiting.promise.then(() => true), second.then(() => false)]);
		allowOpen.resolve();
		assert.equal(await first, "opened");
	} finally { allowOpen.resolve(); retry.resolve(); }
	const result = await second;
	assert.ok(queued, "the second press must wait for the first to finish deciding and publishing its panel");
	assert.equal(result, "closed");
	assert.equal(calls.filter(([method]) => method === "plugin.pane.open").length, 1);
	assert.equal(panes.length, 3);
});

test("a press opens a right 70/30 split with no focus change; another closes only that pane's panel", async () => {
	const world = fakeHerdr(), { a, b, shell, panes, call, calls } = world;
	assert.equal(await toggle({ call, plugin, platform: "darwin" }), "opened");
	assert.deepEqual(calls[2], ["plugin.pane.open", { plugin_id: plugin, entrypoint: "tasks-panel", workspace_id: a.workspace_id, placement: "tab", focus: false, env: { SB_TASKS_ORIGIN_TERMINAL: a.terminal_id, SB_TASKS_ORIGIN_PANE: a.pane_id } }]);
	assert.deepEqual(calls[3], ["pane.move", { pane_id: "w1:p4", focus: false, destination: { type: "tab", tab_id: a.tab_id, target_pane_id: a.pane_id, split: "right", ratio: 0.7 } }]);
	const target = contextPane({ HERDR_PLUGIN_CONTEXT_JSON: JSON.stringify({ focused_pane_id: b.pane_id }) });
	assert.equal(await toggle({ call, plugin, target, platform: "win32" }), "opened", "the press context wins over current global focus");
	assert.ok(calls.some(([method, params]) => method === "plugin.pane.open" && (params.env as { SB_TASKS_ORIGIN_PANE?: string }).SB_TASKS_ORIGIN_PANE === b.pane_id && params.entrypoint === "tasks-panel-windows"));
	assert.equal(await toggle({ call, plugin }), "closed");
	assert.deepEqual(panes.map(p => p.pane_id), [a.pane_id, b.pane_id, shell.pane_id, "w1:p5"]);
	assert.equal(await toggle({ call, plugin, target }), "closed");
	assert.deepEqual(panes, [a, b, shell]);
	assert.equal(calls.some(([method]) => method === "pane.focus"), false);
});

test("an unrelated layout collapse during open cannot redirect the requested divider", async () => {
	const { a, b, panes, call, calls } = fakeHerdr({ removeSibling: true });
	assert.equal(await toggle({ call, plugin }), "opened");
	assert.deepEqual(panes.map(p => [p.pane_id, p.tab_id]), [[a.pane_id, a.tab_id], [b.pane_id, b.tab_id], ["w1:p4", a.tab_id]]);
	assert.ok(calls.every(([method]) => !method.startsWith("layout.")));
});

test("non-Pi or stale action context is a stderr no-op; failed setup closes only the new pane and releases the lock", async (t) => {
	const { a, b, shell, panes, call, calls } = fakeHerdr({ failMove: true });
	const messages: string[] = [];
	const note = (message: string) => messages.push(message);
	assert.equal(await toggle({ call, plugin, target: shell.pane_id, note }), "ignored");
	assert.equal(await toggle({ call, plugin, target: "w1:p999", note }), "ignored");
	assert.deepEqual(calls.map(([method]) => method), ["pane.list", "pane.list"]);
	assert.equal(messages.length, 2);
	assert.match(messages[0], /focus a Pi pane/i);
	const dir = mkdtempSync(join(tmpdir(), "sb-tasks-rollback-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	await assert.rejects(toggle({ call, plugin, lock: actions.toggleLock(dir, "test-instance") }), /did not move.*zoomed_tab/);
	assert.deepEqual(readdirSync(dir), []);
	assert.deepEqual(calls.at(-1), ["plugin.pane.close", { pane_id: "w1:p4" }]);
	assert.deepEqual(panes, [a, b, shell]);
});

test("a panel only looks at its origin and treats definite removal differently from a transient socket failure", async () => {
	const { a, b, panes, call } = fakeHerdr();
	assert.deepEqual(await panelOrigin(call, a.pane_id, a.terminal_id), { kind: "present", file: `s_${A}.jsonl` });
	b.focused = true;
	a.focused = false;
	assert.deepEqual(await panelOrigin(call, a.pane_id, a.terminal_id), { kind: "present", file: `s_${A}.jsonl` });
	a.agent_session = { value: `another_${B}.jsonl` };
	assert.deepEqual(await panelOrigin(call, a.pane_id, a.terminal_id), { kind: "present", file: `another_${B}.jsonl` });
	assert.deepEqual(await panelOrigin(async () => { throw new Error("socket error"); }, a.pane_id, a.terminal_id), { kind: "unavailable" });
	assert.deepEqual(await panelOrigin(call, a.pane_id, "old-terminal"), { kind: "gone" });
	panes.splice(panes.indexOf(a), 1);
	assert.deepEqual(await panelOrigin(call, a.pane_id, a.terminal_id), { kind: "gone" });
});

test("the panel command reads its saved ledger and exits on origin removal", async () => {
	const dir = mkdtempSync(join(tmpdir(), "sb-tasks-run-"));
	const socket = process.platform === "win32" ? `sb-tasks-${randomUUID()}` : join(dir, "herdr.sock");
	const file = join(dir, "sessions", "project", `s_${A}.jsonl`);
	const journal = [
		{ type: "session", id: A, version: 3 },
		{ type: "session_info", id: "name", parentId: null, name: "Prepare the release" },
		{ type: "custom", id: "plan", parentId: "name", customType: "todo/v1", data: { v: 1, nextId: 2, tasks: [{ id: 1, subject: "Build the package", status: "in_progress" }] } },
	].map(value => JSON.stringify(value)).join("\n") + "\n";
	const requests: unknown[] = [];
	let gone = false;
	const server = createServer(client => {
		client.setEncoding("utf8");
		let raw = "";
		client.on("data", part => {
			raw += part;
			if (!raw.includes("\n")) return;
			const { id, method, params } = JSON.parse(raw);
			requests.push([method, params]);
			const reply = gone ? { id, error: { code: "pane_not_found" } } : { id, result: { pane: { pane_id: "w1:p1", terminal_id: "terminal-1", agent: "pi", agent_session: { value: file } } } };
			client.end(`${JSON.stringify(reply)}\n`);
		});
	});
	try {
		// The file's first write happens after the first frame, not on a guessed timer.
		server.listen(process.platform === "win32" ? `\\\\.\\pipe\\${socket}` : socket);
		await once(server, "listening");
		const child = spawn(process.execPath, [fileURLToPath(new URL("../herdr-plugin/tasks-view.mjs", import.meta.url))], {
			env: { ...process.env, PI_CODING_AGENT_DIR: dir, HERDR_SOCKET_PATH: socket, SB_TASKS_ORIGIN_TERMINAL: "terminal-1", SB_TASKS_ORIGIN_PANE: "w1:p1" },
			stdio: ["ignore", "pipe", "pipe"],
		});
		let out = "", err = "", created = false;
		child.stdout.setEncoding("utf8").on("data", part => {
			out += part;
			if (!created && out.includes("Pi session unavailable")) {
				created = true;
				mkdirSync(dirname(file), { recursive: true });
				writeFileSync(file, journal);
			}
			if (out.includes("Goal: Prepare the release")) gone = true;
		});
		child.stderr.setEncoding("utf8").on("data", part => { err += part; });
		const limit = setTimeout(() => child.kill("SIGKILL"), 15_000);
		try {
			assert.deepEqual(await once(child, "close"), [0, null], err);
			assert.match(out, /Goal: Prepare the release/);
			assert.deepEqual(requests, requests.map(() => ["pane.get", { pane_id: "w1:p1" }]));
			assert.ok(requests.length >= 2);
			assert.equal(readFileSync(file, "utf8"), journal, "the panel never writes to the saved ledger");
		} finally {
			clearTimeout(limit);
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		}
	} finally {
		await new Promise<void>(resolve => server.close(() => resolve()));
		rmSync(dir, { recursive: true, force: true });
	}
});

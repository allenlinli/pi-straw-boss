import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
// @ts-expect-error The Herdr plugin is standalone JavaScript, not part of the TypeScript build.
import { contextPane, panelOrigin, toggle } from "../herdr-plugin/tasks.mjs";
// @ts-expect-error The Herdr plugin is standalone JavaScript, not part of the TypeScript build.
import { capacityPath, parseCapacity, readCapacity, renderTasks, sessionId, taskModel } from "../herdr-plugin/tasks-view.mjs";

const manifest = readFileSync(new URL("../herdr-plugin/herdr-plugin.toml", import.meta.url), "utf8");

test("Herdr offers Toggle Tasks on Unix and Windows with a native split entrypoint on each", () => {
	assert.match(manifest, /\[\[actions\]\]\nid = "tasks"\ntitle = "Toggle Tasks"\ncontexts = \["global"\]\nplatforms = \["macos", "linux"\]\ncommand = \["\/bin\/bash", "run\.sh", "tasks\.mjs"\]/);
	assert.match(manifest, /\[\[actions\]\]\nid = "tasks-windows"\ntitle = "Toggle Tasks"\ncontexts = \["global"\]\nplatforms = \["windows"\]\ncommand = \["node", "tasks\.mjs"\]/);
	assert.match(manifest, /\[\[panes\]\]\nid = "tasks-panel"[\s\S]+?command = \["\/bin\/bash", "run\.sh", "tasks-view\.mjs"\]/);
	assert.match(manifest, /\[\[panes\]\]\nid = "tasks-panel-windows"[\s\S]+?command = \["node", "tasks-view\.mjs"\]/);
});

const plugin = "wayne930242.straw-boss";
const A = "00000000-0000-0000-0000-000000000001", B = "00000000-0000-0000-0000-000000000002";
const snapshot = { v: 1, session: A, open: 4, line: {
	who: "Prepare the release", now: "Building the package", count: { done: 1, total: 5 },
	items: [{ t: "Build the package", done: false }, { t: "Check the version", done: true }],
	plan: { nodes: [
		{ id: 2, t: "Build the package", status: "in_progress", owner: "Alice" },
		{ id: 3, t: "Verify the archive", status: "pending", after: [2, 99] },
		{ id: 4, t: "Publish", status: "in_progress", wait: { on: "approval" } },
	] },
}, todos: [{ id: 2, subject: "Build the package" }, { id: 3, subject: "Verify the archive" }, { id: 4, subject: "Publish" }, { id: 5, subject: "Run smoke checks" }],
waitTodos: [{ id: 5, uid: "t_abcdefghij" }] };

function display(data: unknown, columns = 60) {
	return renderTasks(taskModel(data), { columns }).lines.join("\n");
}

test("maps the writer's plan, completed checklist, open todos and wait index to the four task states", () => {
	const model = taskModel(parseCapacity(JSON.stringify(snapshot), A));
	assert.deepEqual(model.count, { done: 1, total: 5 });
	assert.deepEqual(model.rows.map((r: { title: string; state: string; blocker: string; owner: string }) => [r.title, r.state, r.blocker, r.owner]), [
		["Build the package", "active", "", "Alice"],
		["Run smoke checks", "pending", "", ""],
		["Verify the archive", "blocked", "After Build the package, #99", ""],
		["Publish", "blocked", "approval", ""],
		["Check the version", "done", "", ""],
	]);
	const frame = display(snapshot);
	assert.match(frame, /Goal: Prepare the release\s+1\/5\nNow: Building the package/);
	for (const expected of ["✓ Check the version", "▶ Build the package", "○ Run smoke checks", "⏸ Verify the archive", "\napproval\n"]) assert.ok(frame.includes(expected), expected);
});

test("falls back to capacity's job and waits records beyond the plan slice", () => {
	const data = { ...snapshot, doing: [{ todo: 5, owner: "B" }], waits: [{ id: 5, links: ["ticket:ABC-1"] }], todos: [...snapshot.todos, { id: 6, subject: "Later", until: 8.64e15 }, { id: 7, subject: "Now", until: 1 }] };
	const model = taskModel(data, 2);
	assert.match(display(data), /⏸ Run smoke checks\nticket:ABC-1 · B/);
	assert.equal(model.rows.find((row: { id: number }) => row.id === 6).blocker, "Waiting");
	assert.equal(model.rows.find((row: { id: number }) => row.id === 7).state, "pending");
});

test("no file, an empty list, and a finished list are distinct; a new plan clears the completion summary", () => {
	const empty = { v: 1, session: A, open: 0, todos: [] };
	const finished = { ...empty, line: { now: "done (4/4)", count: { done: 4, total: 4 }, items: [{ t: "Shipped", done: true }] } };
	assert.match(display(undefined), /Pi session unavailable/);
	assert.match(display(empty), /No tasks yet/);
	assert.match(display(finished), /4\/4 complete\n✓ Shipped/);
	for (const data of [empty, snapshot]) assert.doesNotMatch(display(data), /4\/4 complete/);
	assert.doesNotMatch(display({ ...finished, open: 1 }), /complete/);
});

test("long lists follow active work, scroll by viewport, and keep count and CJK text bounded on resize", () => {
	const nodes = Array.from({ length: 21 }, (_, n) => ({ id: n + 1, t: `驗收項目${n + 1}`, status: n === 10 ? "in_progress" : "pending" }));
	const model = taskModel({ ...snapshot, line: { ...snapshot.line, who: "一個很長很長的發行計畫名稱", plan: { nodes } }, todos: [] });
	const first = renderTasks(model, { columns: 13, height: 6 });
	assert.match(first.lines[0], /1\/5$/);
	assert.ok(first.lines.some((line: string) => line.startsWith("▶")));
	const farther = renderTasks(model, { columns: 13, height: 6, offset: first.offset, scroll: first.page });
	assert.ok(farther.offset > 0);
	assert.notDeepEqual(farther.lines, first.lines);
	assert.equal(farther.lines[0], first.lines[0]);
	const resized = renderTasks(model, { columns: 8, height: 3 });
	assert.equal(resized.lines.length, 3);
	assert.ok(resized.lines[2].startsWith("▶"));
	assert.ok(resized.lines.every((line: string) => line.replace(/\p{Script=Han}/gu, "xx").length <= 8));
});

test("never passes terminal control characters from capacity text through to a frame", () => {
	const data = { ...snapshot, line: { ...snapshot.line, who: "release\x1b[2J\x9bH\u202e", now: "Build\npackage\x07" } };
	const frame = display(data);
	assert.doesNotMatch(frame.replaceAll("\n", ""), /[\p{Cc}\p{Cf}]/u);
	assert.match(frame, /Now: Build package/);
});

test("session ID and read-only files are isolated per session, even when another file changes or is misnamed", async (t) => {
	assert.equal(sessionId(`/sessions/project/2026-12-01T00-00-00_${A}.jsonl`), A);
	assert.equal(sessionId(`C:\\Users\\me\\sessions\\2026-12-01T00-00-00_${B}.jsonl`), B);
	assert.equal(sessionId(`/sessions/${A}.jsonl`), undefined);
	assert.equal(capacityPath("../../not-a-session"), undefined);
	const dir = mkdtempSync(join(tmpdir(), "sb-tasks-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const a = join(dir, "straw-boss", "capacity", `${A}.json`), b = join(dirname(a), `${B}.json`);
	assert.equal(capacityPath(A, dir), a);
	assert.equal(await readCapacity(A, dir), undefined);
	mkdirSync(dirname(a), { recursive: true });
	writeFileSync(a, JSON.stringify(snapshot));
	writeFileSync(b, JSON.stringify({ ...snapshot, session: B, line: { who: "Unrelated work", now: "Writing the guide" } }));
	const panelA = display(await readCapacity(A, dir)), panelB = display(await readCapacity(B, dir));
	assert.notEqual(panelA, panelB);
	writeFileSync(b, JSON.stringify({ ...snapshot, session: B, line: { who: "Another B plan" } }));
	assert.equal(display(await readCapacity(A, dir)), panelA);
	assert.notEqual(display(await readCapacity(B, dir)), panelB);
	writeFileSync(a, readFileSync(b));
	assert.match(display(await readCapacity(A, dir)), /Pi session unavailable/);
	assert.equal(parseCapacity("{", A), undefined);
});

interface Pane {
	pane_id: string;
	tab_id: string;
	terminal_id: string;
	focused?: boolean;
	agent?: string;
	agent_session?: { value: string };
	tokens?: Record<string, string>;
}
const leaf = (pane_id: unknown) => ({ type: "pane", pane_id });
const split = (direction: string, first: unknown, second: unknown) => ({ type: "split", direction, first, second });

function fakeHerdr({ failResize = false } = {}) {
	const a: Pane = { pane_id: "w1:p1", terminal_id: "t1", tab_id: "w1:t1", agent: "pi", focused: true, agent_session: { value: `s_${A}.jsonl` } };
	const b: Pane = { pane_id: "w1:p2", terminal_id: "t2", tab_id: "w1:t2", agent: "pi", agent_session: { value: `s_${B}.jsonl` } };
	const shell: Pane = { pane_id: "w1:p3", terminal_id: "t3", tab_id: "w1:t1" };
	const panes = [a, b, shell], calls: [string, Record<string, unknown>][] = [], origins = new Map<string, Pane>();
	let n = 3;
	const call = async (method: string, params: Record<string, unknown>) => {
		calls.push([method, params]);
		const pane = panes.find(p => p.pane_id === params.pane_id);
		switch (method) {
			case "pane.list": return { panes: [...panes] };
			case "pane.get": if (pane) return { pane }; else throw Object.assign(new Error("missing"), { code: "pane_not_found" });
			case "plugin.pane.open": {
				const origin = panes.find(p => p.pane_id === params.target_pane_id)!;
				const made = { pane_id: `w1:p${++n}`, terminal_id: `t${n}`, tab_id: origin.tab_id };
				origins.set(made.pane_id, origin);
				panes.push(made);
				return { plugin_pane: { plugin_id: params.plugin_id, entrypoint: params.entrypoint, pane: made } };
			}
			case "layout.export": {
				const origin = origins.get(String(params.pane_id))!;
				const pair = split("right", leaf(origin.pane_id), leaf(params.pane_id));
				return { layout: { root: origin === a ? split("down", leaf(shell.pane_id), pair) : pair } };
			}
			case "layout.set_split_ratio": if (failResize) throw new Error("resize failed"); else return {};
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

test("a press opens a right 70/30 split with no focus change; another closes only that pane's panel", async () => {
	const world = fakeHerdr(), { a, b, shell, panes, call, calls } = world;
	assert.equal(await toggle({ call, plugin, platform: "darwin" }), "opened");
	assert.deepEqual(calls[1], ["plugin.pane.open", { plugin_id: plugin, entrypoint: "tasks-panel", target_pane_id: a.pane_id, placement: "split", direction: "right", focus: false, env: { SB_TASKS_ORIGIN_TERMINAL: a.terminal_id } }]);
	assert.deepEqual(calls[3], ["layout.set_split_ratio", { pane_id: "w1:p4", path: [true], ratio: 0.7 }]);
	const target = contextPane({ HERDR_PLUGIN_CONTEXT_JSON: JSON.stringify({ focused_pane_id: b.pane_id }) });
	assert.equal(await toggle({ call, plugin, target, platform: "win32" }), "opened", "the press context wins over current global focus");
	assert.ok(calls.some(([method, params]) => method === "plugin.pane.open" && params.target_pane_id === b.pane_id && params.entrypoint === "tasks-panel-windows"));
	assert.equal(await toggle({ call, plugin }), "closed");
	assert.deepEqual(panes.map(p => p.pane_id), [a.pane_id, b.pane_id, shell.pane_id, "w1:p5"]);
	assert.equal(await toggle({ call, plugin, target }), "closed");
	assert.deepEqual(panes, [a, b, shell]);
	assert.equal(calls.some(([method]) => method === "pane.focus"), false);
});

test("non-Pi or stale action context is a stderr no-op; failed setup closes only the new pane", async () => {
	const { a, b, shell, panes, call, calls } = fakeHerdr({ failResize: true });
	const messages: string[] = [];
	const note = (message: string) => messages.push(message);
	assert.equal(await toggle({ call, plugin, target: shell.pane_id, note }), "ignored");
	assert.equal(await toggle({ call, plugin, target: "w1:p999", note }), "ignored");
	assert.deepEqual(calls.map(([method]) => method), ["pane.list", "pane.list"]);
	assert.equal(messages.length, 2);
	assert.match(messages[0], /focus a Pi pane/i);
	await assert.rejects(toggle({ call, plugin }), /resize failed/);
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

test("the panel command reads its capacity file and exits on origin removal", async () => {
	const dir = mkdtempSync(join(tmpdir(), "sb-tasks-run-"));
	const socket = process.platform === "win32" ? `sb-tasks-${randomUUID()}` : join(dir, "herdr.sock");
	const file = join(dir, "straw-boss", "capacity", `${A}.json`);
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
			const reply = gone ? { id, error: { code: "pane_not_found" } } : { id, result: { pane: { pane_id: "w1:p1", terminal_id: "terminal-1", agent: "pi", agent_session: { value: `s_${A}.jsonl` } } } };
			client.end(`${JSON.stringify(reply)}\n`);
		});
	});
	try {
		// The file's first write happens after the first frame, not on a guessed timer.
		server.listen(process.platform === "win32" ? `\\\\.\\pipe\\${socket}` : socket);
		await once(server, "listening");
		const child = spawn(process.execPath, [fileURLToPath(new URL("../herdr-plugin/tasks-view.mjs", import.meta.url))], {
			env: { ...process.env, PI_CODING_AGENT_DIR: dir, HERDR_SOCKET_PATH: socket, SB_TASKS_ORIGIN_TERMINAL: "terminal-1", HERDR_PLUGIN_CONTEXT_JSON: '{"focused_pane_id":"w1:p1"}' },
			stdio: ["ignore", "pipe", "pipe"],
		});
		let out = "", err = "", created = false;
		child.stdout.setEncoding("utf8").on("data", part => {
			out += part;
			if (!created && out.includes("Pi session unavailable")) {
				created = true;
				mkdirSync(dirname(file), { recursive: true });
				writeFileSync(file, JSON.stringify(snapshot));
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
			assert.equal(readFileSync(file, "utf8"), JSON.stringify(snapshot), "the panel never writes to capacity");
		} finally {
			clearTimeout(limit);
			if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
		}
	} finally {
		await new Promise<void>(resolve => server.close(() => resolve()));
		rmSync(dir, { recursive: true, force: true });
	}
});

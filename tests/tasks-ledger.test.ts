import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";
import { ledgerOfBranch } from "../src/todo/replay.ts";
// @ts-expect-error The plugin ships standalone JavaScript, not TypeScript runtime imports.
import { createSavedReader, sessionId, trustedSession } from "../herdr-plugin/tasks-ledger.mjs";
// @ts-expect-error The plugin ships standalone JavaScript, not TypeScript runtime imports.
import { capacityTopic, renderTasks, taskModel } from "../herdr-plugin/tasks-view.mjs";
// @ts-expect-error The generator is a standalone Node script.
import { herdrLedger } from "../scripts/build-herdr-ledger.mjs";

const A = "00000000-0000-0000-0000-000000000001", B = "00000000-0000-0000-0000-000000000002";
const header = (id: string) => ({ type: "session", version: 3, id });
const todo = (id: number, status: string, subject: string, fields = {}) => ({ id, status, subject, ...fields });
const name = (name: string, id = "name", parentId: string | null = null) => ({ type: "session_info", name, id, parentId });
const checkpoint = (id: string, parentId: string | null, tasks: ReturnType<typeof todo>[]) => ({ type: "custom", customType: "todo/v1", data: { v: 1, nextId: 99, tasks }, id, parentId });
const delta = (id: string, parentId: string, base: string, changes: ReturnType<typeof todo>[]) => ({ type: "custom", customType: "todo/delta-v1", data: { v: 1, base, sessionId: A, nextId: 99, changes }, id, parentId });
const record = (...items: unknown[]) => items.map(item => JSON.stringify(item)).join("\n") + "\n";
const display = (saved: unknown, columns = 80) => renderTasks(taskModel(saved), { columns }).lines.join("\n");

function journal(t: TestContext) {
	const dir = mkdtempSync(join(tmpdir(), "sb-task-ledger-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const path = (id: string) => join(dir, "sessions", "project", `s_${id}.jsonl`);
	const a = path(A), b = path(B);
	mkdirSync(dirname(a), { recursive: true });
	const env = { PI_CODING_AGENT_DIR: dir }, read = createSavedReader();
	return { dir, a, b, env, read: async (file = a) => read(await trustedSession(file, env)) };
}

test("the standalone ledger replay exactly matches the repository's existing replay code", async () => {
	const path = new URL("../herdr-plugin/ledger-replay.mjs", import.meta.url);
	assert.equal(readFileSync(path, "utf8"), await herdrLedger(), "regenerate with node scripts/build-herdr-ledger.mjs");
});

test("saved ledger data preserves done titles and dependencies beyond the board's 8/20-row limits", async (t) => {
	const { a, read } = journal(t);
	const rows = Array.from({ length: 24 }, (_, i) => todo(i + 2, "pending", `Task ${i + 2}`));
	const c = checkpoint("c", "name", [todo(1, "completed", "Check the version"), ...rows]);
	const d = delta("d", "c", "c", [todo(2, "in_progress", "Build the package", { activeForm: "Building the package", owner: "Alice" }), todo(23, "pending", "Verify the archive", { blockedBy: [1, 2, 88] }), todo(24, "in_progress", "Publish", { metadata: { waitsOn: "approval" } })]);
	writeFileSync(a, record(header(A), name("Prepare the release"), c, d));
	const saved = await read(), model = taskModel(saved);
	assert.deepEqual(saved.snapshot, ledgerOfBranch([c, d]));
	assert.equal(model.rows.length, 25);
	assert.deepEqual(model.count, { done: 1, total: 25 });
	const rendered = renderTasks(model, { columns: 75, height: 33 }).lines.join("\n");
	assert.match(rendered, /Goal: Prepare the release\s+1\/25\nNow: Building the package/);
	for (const text of ["✓ Check the version", "▶ Build the package", "○ Task 3", "⏸ Verify the archive\nAfter Build the package", "⏸ Publish\napproval"]) assert.ok(rendered.includes(text), text);
	assert.doesNotMatch(rendered, /After Check the version|After #88/);
});

test("a non-main without capacity and a main in the same project use only their own saved tasks", async (t) => {
	const { dir, a, b, read } = journal(t);
	const cap = join(dir, "straw-boss", "capacity", `${A}.json`);
	mkdirSync(dirname(cap), { recursive: true });
	writeFileSync(cap, JSON.stringify({ v: 1, session: A, line: { who: "Main topic", items: [{ t: "Do not read preview rows", done: true }] } }));
	writeFileSync(a, record(header(A), checkpoint("a", null, [todo(1, "pending", "Main todo")])));
	writeFileSync(b, record(header(B), checkpoint("b", null, [todo(1, "pending", "Non-main todo")])));
	const a1 = display(await read(a)), b1 = display(await read(b));
	assert.match(a1, /Main todo/);
	assert.match(b1, /Non-main todo/);
	assert.doesNotMatch(a1, /Non-main|preview/);
	assert.equal(await capacityTopic(A, dir), "Main topic");
	assert.equal(await capacityTopic(B, dir), "");
	appendFileSync(b, record(checkpoint("b2", "b", [todo(1, "completed", "Non-main finished")])));
	assert.equal(display(await read(a)), a1);
	assert.match(display(await read(b)), /1\/1 complete\n✓ Non-main finished/);
	writeFileSync(a, readFileSync(b)); // file name still claims A
	assert.equal(await read(a), undefined);
});

test("the next saved branch tip drops abandoned tasks; a saved reset and partial append do not revive them", async (t) => {
	const { a, read } = journal(t);
	const log = record(header(A), name("Original branch"), checkpoint("done", "name", [1, 2, 3, 4].map(id => todo(id, "completed", `Done ${id}`))));
	writeFileSync(a, log);
	assert.match(display(await read()), /4\/4 complete/);
	// A non-ledger message is the newest saved entry. Its nested ledger-looking text has no authority.
	appendFileSync(a, record({ type: "message", id: "branch", parentId: "name", message: { id: "decoy", parentId: "done", customType: "todo/v1", content: "private conversation" } }));
	assert.match(display(await read()), /Goal: Original branch\nNo tasks yet/);
	assert.doesNotMatch(display(await read()), /4\/4 complete|private conversation|Done 4/);
	const reset = record(checkpoint("new", "branch", [todo(1, "in_progress", "New plan")]));
	appendFileSync(a, reset.slice(0, -3));
	assert.match(display(await read()), /No tasks yet/);
	appendFileSync(a, reset.slice(-3));
	assert.match(display(await read()), /▶ New plan/);
	appendFileSync(a, record({ type: "message", id: "reset", parentId: null, message: { content: "not a task" } }));
	assert.match(display(await read()), /No tasks yet/);
	assert.doesNotMatch(display(await read()), /New plan|Original branch/);
	assert.match(display(undefined), /Pi session unavailable/);
});

test("only exact Pi session files inside explicit session roots may be read", async (t) => {
	const { dir, a, env, read } = journal(t);
	assert.equal(sessionId(`C:\\Users\\me\\sessions\\s_${A}.jsonl`), A);
	assert.equal(sessionId(`sessions/${A}.jsonl`), undefined);
	assert.equal(await trustedSession(`s_${A}.jsonl`, env), undefined);
	const outside = join(dir, "elsewhere", `s_${A}.jsonl`);
	mkdirSync(dirname(outside), { recursive: true });
	writeFileSync(outside, record(header(A), name("Outside")));
	assert.equal(await trustedSession(outside, env), undefined);
	assert.equal((await trustedSession(outside, { ...env, PI_CODING_AGENT_SESSION_DIR: dirname(outside) })).id, A);
	if (process.platform !== "win32") {
		symlinkSync(outside, a);
		assert.equal(await trustedSession(a, env), undefined);
		rmSync(a);
	}
	writeFileSync(a, record(header(B), name("Wrong UUID")));
	assert.equal(await read(), undefined);
});

test("dates, resize, scrolling and Unicode control safety in the saved task model", () => {
	const tasks = Array.from({ length: 23 }, (_, n) => todo(n + 1, n === 10 ? "in_progress" : "pending", `驗收項目${n + 1}`));
	tasks[10] = todo(11, "in_progress", "驗收項目11", { activeForm: "Build\npackage\x07" });
	tasks[20] = todo(21, "pending", "Later", { metadata: { until: "2026-12-18T00:00:00Z" } });
	const data = { name: "一個很長很長的發行計畫名稱\x1b[2J\x9bH\u202e", snapshot: { tasks } };
	const model = taskModel(data, Date.parse("2026-12-17"));
	const frame = renderTasks(model, { columns: 13, height: 6 });
	assert.match(frame.lines[0], /0\/23$/);
	assert.ok(frame.lines.some((line: string) => line.startsWith("▶")));
	const farther = renderTasks(model, { columns: 13, height: 6, offset: frame.offset, scroll: frame.page });
	assert.ok(farther.offset > 0);
	const resized = renderTasks(model, { columns: 8, height: 3 });
	assert.ok(resized.lines[2].startsWith("▶"));
	assert.ok(resized.lines.every((line: string) => line.replace(/\p{Script=Han}/gu, "xx").length <= 8));
	assert.doesNotMatch(display(data).replaceAll("\n", ""), /[\p{Cc}\p{Cf}]/u);
	assert.equal(model.rows.find((row: { id: number }) => row.id === 21).blocker, "Until 2026-12-18T00:00:00Z");
	assert.equal(taskModel(data, Date.parse("2026-12-19")).rows.find((row: { id: number }) => row.id === 21).state, "pending");
});

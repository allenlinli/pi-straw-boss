import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createHost } from "../src/host/index.ts";
import { HerdrSurfaceProvider } from "../src/host/herdr/herdr-surface-provider.ts";
import { simpleApi } from "../src/host/surface.ts";
import { fakePi } from "./host-fake.ts";

const session = "1234abcd-1234-4567-8901-abcd12345678", uid = "t_abcdefghij";
const own = "npm run test:one -- tests/host-brief-checks.test.ts", joinAnchor = "npm test";
const rule = "Run only what covers your diff, once after your last edit; full suites and whole-project type-checks or builds are the parent's unless your check names them.";
interface Row { id: number; subject?: string; uid?: string; anchor?: string; metadata?: { anchor: string }; blockedBy?: number[]; status?: string }
const pair = [{ id: 1, uid, subject: "List each worker’s checks", anchor: own }, { id: 2, subject: "Release checkpoint", blockedBy: [1], anchor: joinAnchor }];
const entry = (rows: Row[]) => ({ type: "custom", customType: "todo/v1", data: { v: 1, nextId: rows.length + 1, tasks: rows.map(r => ({ subject: "check", status: "pending", ...r })) } });

// Observe the task the registered host tool passes to its engine; no test-only formatter.
async function brief(rows: Row[], item?: string) {
	const f = fakePi("test"), api = simpleApi(f.pi, { persistentRole: () => false });
	let text: string | undefined, reads = 0;
	api.registerTool({ name: "subagent", parameters: {}, execute: (_: string, p: { task: string }) => { text = p.task; return { content: [] }; } } as never);
	Object.assign(f.ctx.sessionManager, { getSessionId: () => session, getBranch: () => (reads++, [entry(rows)]) });
	await f.tools[0]!.tool!.execute("call", { task: "Implement.", item }, undefined, undefined, f.ctx);
	assert.ok(text);
	if (!item) assert.equal(reads, 0);
	return text;
}

test("a bound worker gets its check and the parent gets the direct join, not another todo or a tombstone", async () => {
	const rows = [...pair, { id: 3, anchor: "unrelated" }, { id: 4, blockedBy: [2], anchor: "indirect" }, { id: 5, blockedBy: [1], status: "deleted", anchor: "removed" }];
	for (const item of [uid, "1234ABCD#1"]) {
		const text = await brief(rows, item);
		assert.ok(text.includes(`Your check: ${own}\nParent runs these; do not run them:\n- Release checkpoint: npm test\n${rule}`), text);
		assert.doesNotMatch(text, /unrelated|indirect|removed/);
	}
});
test("no item leaves the task unchanged without reading the branch", async () => assert.equal(await brief(pair), "Implement."));
test("no anchor and no dependents, an unknown item or another session's id leaves the task unchanged", async () => {
	for (const item of [uid, "1234abcd#9", "ffffffff#2"]) assert.equal(await brief([{ id: 1, uid }, { id: 2, anchor: "other" }], item), "Implement.");
});
test("legacy metadata.anchor supplies either check; a top-level anchor wins", async () => {
	const rows = [{ id: 1, metadata: { anchor: "legacy own" } }, { id: 2, subject: "Legacy join", blockedBy: [1], metadata: { anchor: "legacy parent" } }];
	assert.match(await brief(rows, "1234abcd#1"), /Your check: legacy own[\s\S]*Legacy join: legacy parent/);
	assert.doesNotMatch(await brief(rows.map(r => ({ ...r, anchor: "current" })), "1234abcd#1"), /legacy own|legacy parent/);
});
test("a dependent without an anchor still names the parent's checkpoint", async () => {
	assert.match(await brief([{ id: 1, uid }, { id: 2, subject: "Manual check", blockedBy: [1] }], uid), /Parent runs these; do not run them:\n- Manual check/);
});
test("long checks fit in 600 characters and count the omitted checkpoints", async () => {
	const joins = Array.from({ length: 25 }, (_, i) => ({ id: i + 2, subject: `Join ${i}: ${"s".repeat(200)}`, blockedBy: [1], anchor: `npm run check${i} ${"x".repeat(600)}` }));
	const block = (await brief([{ id: 1, uid, anchor: own.repeat(20) }, ...joins], uid)).slice("Implement.".length);
	assert.ok(block.length <= 600 && block.endsWith(rule), block);
	const shown = block.match(/^- Join \d+/gm)?.length ?? 0;
	assert.ok(shown > 0 && shown < joins.length && block.includes("npm run check0"), block);
	assert.ok(block.includes(`+${joins.length - shown} more`), block);
});

// Run the actual Maestro tools through to the pi command. Stop at the pane boundary and open its @file, exactly the one pi receives, without starting a child, a supervisor or a live Herdr.
test("the real launch and resume commands give the child's first message the current checks", async t => {
	const root = fileURLToPath(new URL("../", import.meta.url)), f = fakePi(`${root}src/host/index.ts`);
	const dir = mkdtempSync(join(process.env.HOME!, "brief-")), file = join(dir, "parent.jsonl");
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	writeFileSync(file, JSON.stringify({ type: "session", version: 3, id: session, cwd: dir }) + "\n");
	let message = "", childSession = "", activityFile = "", parent = session, rows = pair;
	const p = HerdrSurfaceProvider.prototype;
	t.mock.method(p, "isAvailable", () => true); t.mock.method(p, "createSurface", async () => "test-pane");
	t.mock.method(p, "waitForShellReady", async () => {}); t.mock.method(p, "closeSurface", async () => {});
	t.mock.method(p, "waitForSurfaceAbsence", async () => {}); t.mock.method(p, "listSurfaces", async () => []);
	t.mock.method(p, "runScript", async (_: string, command: string) => {
		const arg = /'@([^']+\.md)'/.exec(command); assert.ok(arg, command);
		message = readFileSync(arg[1]!, "utf8");
		childSession = /--session '([^']+)'/.exec(command)![1]!;
		activityFile = /PI_SUBAGENT_ACTIVITY_FILE='([^']+)'/.exec(command)![1]!;
		throw new Error("captured first message");
	});
	const model = { id: "test", provider: "local", reasoning: false };
	Object.assign(f.ctx, { cwd: dir, model, modelRegistry: { getAvailable: () => [model], getAll: () => [model], find: () => model } });
	Object.assign(f.ctx.sessionManager, { getSessionId: () => parent, getSessionDir: () => dir, getSessionFile: () => file, getBranch: () => [entry(rows)] });
	createHost({ choice: () => ({ host: "sb", from: "test" }), root })(f.pi);
	await f.emit("session_start");
	for (const [i, tool] of (["subagent", "subagent_resume", "subagent_resume", "subagent_resume"] as const).entries()) {
		const fresh = tool === "subagent", instruction = fresh ? "Make the change." : "Check the fix.";
		if (!fresh) {
			// The intercepted pane did not start pi to create its header. Resume the actual launch policy from the first call.
			writeFileSync(childSession, JSON.stringify({ type: "session", version: 3, id: "child", cwd: dir }) + "\n");
			if (i === 2) parent = "abcdef12-7654-4567-abcd-123456789012";
			rows = pair.map(row => row.id === 2 ? { ...row, anchor: `join for ${parent}` } : row);
		}
		const params = fresh ? { task: instruction } : { sessionPath: childSession, message: instruction };
		const item = i === 2 ? undefined : `${parent.slice(0, 8)}#1`;
		message = "";
		const def = f.tools.findLast(r => r.name === tool)!.tool!;
		await assert.rejects(async () => def.execute("call", { ...params, name: "brief", item }, undefined, undefined, f.ctx), /captured first message/);
		assert.ok(message.includes(instruction));
		assert.equal(dirname(activityFile), join(dir, "artifacts", parent, "subagent-activity"), "the run the host supervises belongs to the current caller");
		if (!item) { assert.equal(message, instruction, "a cross-parent resume does not carry the old item's checks"); continue; }
		await t.test(`${tool} first-message artifact (${parent})`, () => assert.ok(message.includes(`Your check: ${own}`) && message.includes(`Release checkpoint: ${rows[1]!.anchor}`) && message.includes(rule), message));
	}
});

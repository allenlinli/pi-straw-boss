import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createHost } from "../src/host/index.ts";
import { HerdrSurfaceProvider } from "../src/host/herdr/herdr-surface-provider.ts";
import { simpleApi } from "../src/host/surface.ts";
import { HEADER_START, noteParent, parentExports, withoutHeader } from "../src/host/parentlink.ts";
import { fakePi } from "./host-fake.ts";

const session = "1234abcd-1234-4567-8901-abcd12345678", uid = "t_abcdefghij";
const own = "npm run test:one -- tests/host-brief-checks.test.ts", joinAnchor = "npm test";
const rule = "Run only what covers your diff, once after your last edit; full suites and whole-project type-checks or builds are the parent's unless your check names them.";
interface Row { id: number; subject?: string; uid?: string; anchor?: string; metadata?: { anchor?: string; boundBranch?: object }; check?: object; blockedBy?: number[]; status?: string }
const pair = [{ id: 1, uid, subject: "List each worker’s checks", anchor: own }, { id: 2, subject: "Release checkpoint", blockedBy: [1], anchor: joinAnchor }];
const entry = (rows: Row[]) => ({ type: "custom", customType: "todo/v1", data: { v: 1, nextId: rows.length + 1, tasks: rows.map(r => ({ subject: "check", status: "pending", ...r })) } });

/** The launch line Maestro writes for a run `name` whose first message (its preamble, then the task) is in an `@` file, as the pane runs it. */
const scratch = mkdtempSync(join(process.env.SB_TEST_ROOT!, "launch-"));
let scripts = 0;
function launchOf(name: string, task: string): string {
	const file = join(scratch, `it's-${++scripts}.md`);
	writeFileSync(file, `\n\nComplete your task autonomously.\n\n${task}`);
	return `PI_SUBAGENT_NAME='${name.replaceAll("'", "'\\''")}' pi '@${file.replaceAll("'", "'\\''")}'`;
}
// Observe the task the registered host tool passes to its engine; no test-only formatter. `ledger` answers `todo:check` on the bus as pi-todo-ledger does; `file` is the parent's session file.
async function brief(rows: Row[], item?: string, ledger?: (req: { item: string; cwd: string }) => unknown, file?: string, name = "brief-w", phase?: () => unknown) {
	const f = fakePi("test"), api = simpleApi(f.pi, { persistentRole: () => false });
	let text: string | undefined, reads = 0;
	api.registerTool({ name: "subagent", parameters: {}, execute: (_: string, p: { task: string }) => { text = p.task; return { content: [] }; } } as never);
	if (ledger) f.pi.events.on("todo:check", (req) => { (req as { out?: unknown }).out = ledger(req as { item: string; cwd: string }); });
	if (phase) f.pi.events.on("todo:phase", req => { (req as { out?: unknown }).out = phase(); });
	Object.assign(f.ctx.sessionManager, { getSessionId: () => session, getBranch: () => (reads++, [entry(rows)]), getSessionFile: () => file });
	await f.tools[0]!.tool!.execute("call", { name, task: "Implement.", item }, undefined, undefined, f.ctx);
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
test("an unknown item or another session's id leaves the task unchanged; a todo of the launcher's own gets its header even with no anchor and no dependents", async () => {
	for (const item of ["1234abcd#9", "ffffffff#2"]) assert.equal(await brief([{ id: 1, uid }, { id: 2, anchor: "other" }], item), "Implement.");
	assert.equal(await brief([{ id: 1, uid, subject: "Bare" }, { id: 2, anchor: "other" }], uid), `${HEADER_START}\n#1 Bare\nYour own todos only subdivide this item: create one only for a step smaller than it, with a check that covers that step. Working the whole item, create none and show this check.\n(end of the parent item)\n\nImplement.`);
});
test("the parent item's header leads the task with the ledger's rendered check and the link; the joins follow it without restating the own check", async () => {
	const rendered = "Check #1 (armed, bound to feat/x @ 5f0c2a9)\n  run:    npm run test:one -- tests/host-brief-checks.test.ts";
	const asked: { item: string; cwd: string }[] = [];
	const text = await brief(pair, uid, (req) => (asked.push(req), { ok: true, phase: "armed", rendered }), "/s/parent.jsonl");
	assert.ok(text.startsWith(`${HEADER_START}\n#1 List each worker’s checks\n${rendered}\nparent: {"session":"/s/parent.jsonl","item":"${uid}"}\n`), text);
	assert.ok(text.includes(`(end of the parent item)\n\nImplement.\n\nParent runs these; do not run them:\n- Release checkpoint: npm test\n${rule}`), text);
	assert.doesNotMatch(text, /Your check:/, "the header carries the own check");
	assert.equal(asked[0]!.item, uid, "the ledger is asked about the launch's item");
	assert.equal(withoutHeader(text), `Implement.\n\nParent runs these; do not run them:\n- Release checkpoint: npm test\n${rule}`);
	const command = launchOf("brief-w", text);
	assert.equal(parentExports(command), `export PI_SUBAGENT_PARENT_ITEM='${uid}' PI_SUBAGENT_PARENT_SESSION='/s/parent.jsonl'`, "the launch script exports the link");
	assert.equal(parentExports(command), undefined, "taken once");
	const local = await brief(pair.map(({ uid: _, ...r }) => r), "1234abcd#1", () => ({ ok: true, phase: "none" }), "/s/parent.jsonl");
	assert.match(local, /^Parent item[\s\S]*\nparent: \{"session":"\/s\/parent.jsonl","item":"1234abcd#1"\}\n/, "a todo without a uid links by its <session8>#<id>");
	assert.match(local, /Your check: npm run test:one/, "no rendered check: the anchor still reaches the child");
	parentExports(launchOf("brief-w", local));
});
test("the link is both variables or neither: no absolute session file, or a launch of the same name without item, exports nothing", async () => {
	assert.equal(parentExports(launchOf("brief-w", await brief(pair, uid, undefined, "relative.jsonl"))), undefined);
	noteParent("brief-w", { item: uid, session: "/s/p.jsonl" });
	assert.equal(parentExports(launchOf("brief-w", await brief(pair))), undefined, "a launch of that name without item takes no other launch's link");
	const old = launchOf("old", `${HEADER_START}\n#1 x\nparent: {"session":"/s/p.jsonl","item":"${uid}"}\n(end of the parent item)\n\nt`);
	noteParent("old", { item: uid, session: "/s/p.jsonl" }, Date.now() - 11 * 60_000);
	assert.equal(parentExports(old), undefined, "a note older than ten minutes is not used");
	assert.equal(parentExports(launchOf("forged", `${HEADER_START}\n#1 x\nparent: {"session":"/s/p.jsonl","item":"${uid}"}\n(end of the parent item)\n\nt`)), undefined, "a header sb did not note links nothing");
});
test("RV-F004: concurrent launches of one name each get their own link, whatever order their scripts start in", async () => {
	const [a, b] = [await brief(pair, uid, undefined, "/s/a.jsonl", "Resume"), await brief(pair, undefined, undefined, "/s/b.jsonl", "Resume")];
	const [c, d] = [await brief(pair, uid, undefined, "/s/c.jsonl", "Resume"), await brief(pair, uid, undefined, "/s/d.jsonl", "Resume")];
	assert.equal(parentExports(launchOf("Resume", b)), undefined, "the launch without item, started first, gets none");
	assert.equal(parentExports(launchOf("Resume", d)), `export PI_SUBAGENT_PARENT_ITEM='${uid}' PI_SUBAGENT_PARENT_SESSION='/s/d.jsonl'`);
	assert.equal(parentExports(launchOf("Resume", a)), `export PI_SUBAGENT_PARENT_ITEM='${uid}' PI_SUBAGENT_PARENT_SESSION='/s/a.jsonl'`);
	assert.equal(parentExports(launchOf("Resume", c)), `export PI_SUBAGENT_PARENT_ITEM='${uid}' PI_SUBAGENT_PARENT_SESSION='/s/c.jsonl'`);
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
	const text = await brief([{ id: 1, uid, anchor: own.repeat(20) }, ...joins], uid), block = text.slice(text.indexOf("Implement.") + "Implement.".length);
	assert.ok(block.length <= 600 && block.endsWith(rule), block);
	const shown = block.match(/^- Join \d+/gm)?.length ?? 0;
	assert.ok(shown > 0 && shown < joins.length && block.includes("npm run check0"), block);
	assert.ok(block.includes(`+${joins.length - shown} more`), block);
});

const bound = { ...pair[0]!, metadata: { boundBranch: { repo: "/r/.git", ref: "feat/x" } }, check: { commands: [own, "npm run unit"], new: [1], verdicts: [{ kind: "review", text: "independent" }] } };
const staticCheck = () => ({ ok: true, phase: "locked", rendered: "Static check: run both" });
const report = {
	phase: "locked", bound: true, head: "a".repeat(40), completable: false, rendered: "Only the second command still needs red.\nReview: independent",
	missing: { commands: ["npm run unit"], red: ["npm run unit"], verdicts: [{ index: 0, kind: "review", text: "independent" }] },
};
const answer = (r: unknown) => ({ items: { [uid]: r } });
const freshBrief = (phase: () => unknown, row: Row = bound, item = uid) => brief([row], item, staticCheck, undefined, "brief-w", phase);

test("a local uid gets the ledger's rendering once; the launcher does not infer success from an empty missing list", async () => {
	const text = await freshBrief(async () => answer(report));
	assert.equal(text.split(report.rendered).length, 2, text);
	assert.doesNotMatch(text, /Static check|Your check:/);
	const empty = { commands: [], red: [], verdicts: [] };
	for (const reply of [
		{ items: { t_otherother: report } }, { ...answer(report), session: "another" }, { ...answer(report), error: "read failed" },
		answer({ ...report, rendered: undefined, missing: empty, reason: "unreadable checkout" }),
		answer({ ...report, phase: "shown", completable: true, rendered: undefined, missing: empty }),
		answer({ ...report, session: "other" }), answer({ ...report, uid: "t_zyxwvutsrq" }), answer({ ...report, reason: {} }),
		answer({ ...report, rendered: "   " }), answer({ ...report, rendered: 1 }), answer({ ...report, phase: "none" }),
		answer({ ...report, head: undefined }), answer({ ...report, bound: false }), answer({ ...report, missing: {} }),
		answer({ ...report, missing: { ...empty, runner: "sb" } }), answer({ ...report, error: "read failed" }),
	]) assert.match(await freshBrief(async () => reply), /Static check: run both/, JSON.stringify(reply));
	for (const peer of [() => undefined, () => { throw new Error("emit"); }, async () => { throw new Error("rejected"); }, () => ({ then() {} })])
		assert.match(await freshBrief(peer), /Static check: run both/);
});

test("no phase lookup for a foreign, unbound, closed, runner or uid-less item", async () => {
	let calls = 0;
	const phase = async () => { calls++; return answer(report); };
	assert.equal(await freshBrief(phase, bound, "ffffffff#1"), "Implement.");
	for (const row of [pair[0]!, { ...bound, status: "completed" }, { ...bound, check: { runner: "sb", result: "metadata.sb.result" } }, { ...bound, uid: undefined }])
		assert.match(await freshBrief(phase, row, "1234abcd#1"), /Static check: run both/);
	assert.equal(calls, 0);
});

for (const name of ["subagent", "subagent_resume"]) test(`${name} cannot use a retired host after waiting for the ledger`, async () => {
	const f = fakePi("test"), api = simpleApi(f.pi, { persistentRole: () => false });
	const phase = Promise.withResolvers<unknown>(), file = join(scratch, `${name}.jsonl`);
	writeFileSync(file, JSON.stringify({ type: "session", cwd: scratch }) + "\n");
	Object.assign(f.ctx.sessionManager, { getSessionId: () => session, getSessionFile: () => join(scratch, "source.jsonl"), getBranch: () => [entry([bound])] });
	let asked = false, dispatched = false;
	api.registerTool({ name, parameters: {}, execute: () => { dispatched = true; return { content: [] }; } } as never);
	f.pi.events.on("todo:check", req => { (req as { out?: unknown }).out = staticCheck(); });
	f.pi.events.on("todo:phase", req => { asked = true; (req as { out?: unknown }).out = phase.promise; });
	await f.emit("session_start");
	const params = name === "subagent" ? { task: "Implement." } : { sessionPath: file, message: "Resume." };
	const call = f.tools[0]!.tool!.execute("call", { ...params, item: uid }, undefined, undefined, f.ctx);
	assert.ok(asked);
	await f.emit("session_shutdown", { reason: "new", targetSessionFile: join(scratch, "next.jsonl") });
	phase.resolve(answer(report));
	await assert.rejects(Promise.resolve(call), /does not control the subagent host/);
	assert.equal(dispatched, false);
});

test("a review claim arriving after host retirement releases the claim without starting Maestro", async () => {
	const f = fakePi("test"), api = simpleApi(f.pi, { persistentRole: () => false });
	const claim = Promise.withResolvers<unknown>();
	let dispatched = false, released = false;
	api.registerTool({ name: "subagent", parameters: {}, execute: () => { dispatched = true; return { content: [] }; } } as never);
	f.pi.events.on("straw-boss:review-launch", req => { (req as { answer?: unknown }).answer = claim.promise; });
	await f.emit("session_start");
	const call = f.tools[0]!.tool!.execute("call", { task: "Review.", review: "T1#1" }, undefined, undefined, f.ctx);
	await f.emit("session_shutdown", { reason: "reload" });
	claim.resolve({ finish: async ({ failed }: { failed: boolean }) => { released = failed; } });
	await assert.rejects(Promise.resolve(call), /does not control the subagent host/);
	assert.equal(dispatched, false);
	assert.equal(released, true);
});

test("a slow phase reply costs at most one second and cannot replace a later launch's check", async t => {
	t.mock.timers.enable({ apis: ["setTimeout"] });
	const late = Promise.withResolvers<unknown>();
	let asked = false;
	const pending = freshBrief(() => { asked = true; return late.promise; });
	assert.ok(asked);
	t.mock.timers.tick(1000);
	assert.match(await pending, /Static check: run both/);
	late.resolve(answer(report));
	assert.match(await freshBrief(async () => ({ items: {} })), /Static check: run both/);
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
	let exports: string | undefined;
	t.mock.method(p, "runScript", async function (this: HerdrSurfaceProvider, _: string, command: string) {
		exports = this.launchLines(command);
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
	const checkout = mkdtempSync(join(dir, "child checkout-"));
	const requests: unknown[] = [], checks: unknown[] = [];
	const updates = [report, { ...report, phase: "shown", completable: true, missing: { commands: [], red: [], verdicts: [] }, rendered: "Both commands witnessed on this head." }];
	for (const [i, tool] of (["subagent", "subagent_resume", "subagent_resume", "subagent_resume", "subagent", "subagent_resume"] as const).entries()) {
		const fresh = tool === "subagent", instruction = fresh ? "Make the change." : "Check the fix.";
		if (!fresh) {
			// The intercepted pane did not start pi to create its header. Resume the actual launch policy from the first call.
			writeFileSync(childSession, JSON.stringify({ type: "session", version: 3, id: "child", cwd: i >= 4 ? checkout : dir }) + "\n");
			if (i === 2) parent = "abcdef12-7654-4567-abcd-123456789012";
			rows = pair.map(row => row.id === 2 ? { ...row, anchor: `join for ${parent}` } : row);
		}
		if (i === 4) {
			f.pi.events.on("todo:check", req => { checks.push({ ...req as object }); (req as { out?: unknown }).out = staticCheck(); });
			f.pi.events.on("todo:phase", req => { requests.push({ ...req as object }); (req as { out?: unknown }).out = Promise.resolve(answer(updates[requests.length - 1])); });
		}
		if (i >= 4) rows = [bound, rows[1]!];
		const params = fresh ? { task: instruction, cwd: i >= 4 ? checkout : dir } : { sessionPath: childSession, message: instruction };
		const item = i === 2 ? undefined : `${parent.slice(0, 8)}#1`;
		message = "";
		const def = f.tools.findLast(r => r.name === tool)!.tool!;
		await assert.rejects(async () => def.execute("call", { ...params, name: "brief", item }, undefined, undefined, f.ctx), /captured first message/);
		assert.ok(message.includes(instruction));
		assert.equal(dirname(activityFile), join(dir, "artifacts", parent, "subagent-activity"), "the run the host supervises belongs to the current caller");
		if (!item) { assert.equal(message, instruction, "a cross-parent resume does not carry the old item's checks"); assert.doesNotMatch(exports ?? "", /PI_SUBAGENT_PARENT/); continue; }
		const rendered = updates[i - 4]?.rendered;
		assert.ok(`\n${message}`.includes(`\n${HEADER_START}\n#1 List each worker’s checks\n${rendered ? `${rendered}\n` : ""}parent: {"session":${JSON.stringify(file)},"item":"${uid}"}\n`), message);
		assert.match(exports ?? "", new RegExp(`export PI_SUBAGENT_PARENT_ITEM='${uid}' PI_SUBAGENT_PARENT_SESSION='${file.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}'`), "the launch and every resume pass the link again");
		assert.ok(message.includes(`Release checkpoint: ${rows[1]!.anchor}`) && message.includes(rule), message);
		if (!rendered) {
			await t.test(`${tool} first-message artifact (${parent})`, () => assert.ok(message.includes(`Your check: ${own}`), message));
			continue;
		}
		assert.deepEqual(checks[i - 4], { v: 1, item, cwd: checkout, ...(!fresh && { resume: true }) });
		assert.deepEqual(requests[i - 4], { v: 1, session: parent, items: [uid], fresh: true, renderCwd: checkout });
		assert.equal(requests.length, i - 3);
		assert.equal(message.split(rendered).length, 2, message);
		assert.doesNotMatch(message, /Static check|Your check:/);
		if (!fresh) assert.ok(!message.includes(report.rendered), message);
	}
});

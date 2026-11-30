import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { World } from "./fakes.ts";
import { attachLedger } from "./ledger-fake.ts";
import { repos } from "./topic-fixture.ts";

async function source(t: TestContext) {
	const w = new World();
	t.after(() => w.stopAll());
	w.autoMains();
	const m = w.agent({ id: "source", name: "source", pane: "wA:p1", tab: "wA:t1" });
	m.cwd = repos().sb;
	attachLedger(m, join(w.stateDir, "moves"));
	await m.start();
	await m.promote();
	await m.run();
	return { w, m };
}
const textOf = (r: { content: { type: string; text?: string }[] }) => r.content.map((c) => c.text).join("");

for (const bound of [true, false]) test(`handover before writing a handoff: ${bound ? "name each open ticket once" : "no reminder for unbound work"}`, async (t) => {
	const { w, m } = await source(t);
	const subject = bound ? "MP-123: implement feature" : "investigate a regression after MP-123";
	await m.tool("todo", { action: "create", tasks: [{ subject }, { subject }, { subject: "MP-777: settled" }, { subject: "MP-888: abandoned" }, { subject: "local work", metadata: { note: "see MP-999" } }] });
	await m.tool("todo", { action: "update", id: 3, status: "completed" });
	await m.tool("todo", { action: "update", id: 4, status: "deleted" });
	const params = { reason: "rotate" };
	const advice = textOf(await m.tool("boss_handover", params));
	assert.equal(w.herdr.commands("tab", "create").length, 0, "preparation never opens a successor");
	if (bound) {
		assert.match(advice, /team_work handoff/);
		assert.equal(advice.match(/MP-123/g)?.length, 1);
	} else assert.doesNotMatch(advice, /team_work|MP-123/);
	assert.doesNotMatch(advice, /MP-777|MP-888|MP-999/);
	mkdirSync(w.stateDir, { recursive: true });
	const handoff = join(w.stateDir, "rotation.md");
	writeFileSync(handoff, "Handoff");
	const finished = textOf(await m.tool("boss_handover", { ...params, handoff }));
	assert.match(finished, /Opened your successor/);
	assert.equal(finished.includes("team_work handoff"), bound, "a caller with a ready file still sees the applicable tickets");
});

test("fork reminds the source only for tickets it actually moved, including recovery", async (t) => {
	const { m } = await source(t);
	await m.tool("todo", { action: "create", tasks: [{ subject: "MP-11: keep here" }, { subject: "MP-22: move" }, { subject: "see MP-33 in release notes" }] });
	const fork = (ids: number[]) => m.tool("boss_fork", { ids, topic: { name: "docs", scope: "guides" }, why: "split work" });
	for (const result of [await fork([2]), await fork([2])]) {
		const advice = textOf(result);
		assert.match(advice, /team_work handoff/);
		assert.match(advice, /MP-22/);
		assert.doesNotMatch(advice, /MP-11|MP-33/);
	}
	assert.doesNotMatch(textOf(await fork([3])), /team_work/);
});

test("integrator closes once per work order after landing, using one merged ticket and the merge SHA", () => {
	const prompt = readFileSync(new URL("../prompts/integrator.md", import.meta.url), "utf8");
	assert.match(prompt, /after .*lands[^\n]*team_work close` once per (?:work )?order[^\n]*one merged ticket[^\n]*`mergedSha`/i);
	assert.doesNotMatch(prompt, /anchorloop|car slip/i);
});

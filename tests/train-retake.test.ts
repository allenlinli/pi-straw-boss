import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { testsOnly } from "../src/server/carretake.ts";
import { writeYard } from "../src/train/board.ts";
import { receiptRisk, rowRefusal } from "../src/train/risk.ts";
import { carWorld, COORD, git, INTEG } from "./train-car-rig.ts";
import { CODE, slip } from "./train-fixtures.ts";

test("test-only means known test sources on both sides of a rename, never a config, link, or unreadable diff", () => {
	const raw = (p: string, status = "M", modes = "100644 100644") => `:${modes} aaaaaaa bbbbbbb ${status}\0${p}\0`;
	for (const p of ["src/foo.test.mts", "foo.vitest.spec.ts", "a b/foo.spec.jsx", "foo_test.go", "test_foo.py", "foo_test.py", "FooTests.cs"]) assert.ok(testsOnly(raw(p)), p);
	for (const text of ["", raw("tests/package.json"), raw("tests/deploy.ts"), raw("foo.test.ts", "M", "120000 120000"), raw("foo.test.ts", "M", "160000 160000"), raw("prod.ts", "D") + raw("foo.test.ts", "A")]) assert.equal(testsOnly(text), false);
});

test("a returned car keeps its old weight across test-only retakes, not across a mixed delta", async () => {
	const w = carWorld();
	try {
		git(w.work, "init");
		mkdirSync(join(w.work, ".straw-boss"));
		writeFileSync(join(w.work, ".straw-boss/apps.json"), JSON.stringify({ apps: [{ name: "web", dir: ".", integration: { budget: 6 } }] }));
		const head = (name: string) => { writeFileSync(join(w.work, name), name); git(w.work, "add", name); git(w.work, "commit", "-m", name); return git(w.work, "rev-parse", "HEAD"); };
		const receive = async (h: string, tier: string) => {
			w.tick(1000);
			w.book.noteForward({ fwd: "e".repeat(16), from: COORD, to: [INTEG], text: slip({ head: h, risk: `${tier} @ ${h} | scope: widget | signals: core`, accept: "none" }) });
			return w.integ.set({ state: "received", car: { head: h, project: "acme" }, fields: { train: CODE, departs: "next" } });
		};
		const sendBack = (h: string) => w.integ.set({ state: "returned", car: { project: "acme", head: h }, fields: { reason: "fix test types" } });
		const first = head("widget.ts"); await receive(first, "light"); await sendBack(first);
		// Its former train actually carried it at medium (already bumped), not the slip's light.
		const at = new Date(w.now()).toISOString();
		writeYard(w.stateDir, { v: 1, project: "acme", updated: at, writer: { session: INTEG, pid: 111, started: at }, trains: [{ code: CODE, app: "web", status: "opened", session: "train", cars: [{ tickets: ["T-15"], branch: "fix/t-15", head: first, coordinator: COORD, departs: "next", accept: "none", risk: { declared: "light", tier: "medium", signals: ["core"], bumped: "2026-11-06-a" } }] }] });
		const second = head("widget.spec.ts"), kept = await receive(second, "light");
		assert.deepEqual(kept.retained, { head: first, tier: "medium" });
		const value = `light @ ${second} | scope: widget | signals: core`, row = { declared: "light", tier: "medium", signals: ["core"], retained: first } as const;
		assert.equal(rowRefusal(row), undefined);
		assert.equal(receiptRisk(value, second, row, true, kept.retained), undefined);
		assert.match(String(receiptRisk(value, second, row, true)), /verified at receipt/);
		assert.match(String(receiptRisk(value, second, { ...row, retained: undefined, bumped: CODE }, true, kept.retained)), /keep tier medium/);
		assert.match(String(rowRefusal({ ...row, bumped: CODE })), /instead of/);
		await sendBack(second);
		const third = head("widget.test.ts"); assert.deepEqual((await receive(third, "light")).retained, { head: second, tier: "medium" });
		await sendBack(third);
		const higher = head("higher.spec.ts"), heavy = await receive(higher, "heavy");
		assert.deepEqual(heavy.retained, { head: third, tier: "heavy" }, "the new declaration cannot be discounted");
		assert.equal(w.book.viewOf("acme", "web", higher)?.file.effectiveTier, "heavy");
		const higherValue = `heavy @ ${higher} | scope: widget | signals: core`, higherRow = { ...row, retained: third, declared: "heavy", tier: "heavy" } as const;
		const oldReceipt = { head: third, tier: "medium" } as const;
		assert.equal(receiptRisk(higherValue, higher, higherRow, true, oldReceipt), undefined);
		assert.match(String(rowRefusal({ ...higherRow, tier: "medium" })), /below the declared tier/);
		assert.match(String(receiptRisk(higherValue, higher, { ...higherRow, tier: "medium" }, true, oldReceipt)), /keep tier heavy/);
		await sendBack(higher);
		head("new.test.ts"); const mixed = head("new.ts"), retake = await receive(mixed, "medium"); assert.equal(retake.retained, undefined);
		assert.equal(w.book.viewOf("acme", "web", mixed)?.file.effectiveTier, "heavy", "the ordinary one-tier bump is recorded at receipt");
		assert.deepEqual([retake.bumped, w.book.viewOf("acme", "web", mixed)?.file.bumped], [{ tier: "heavy", train: CODE }, CODE], "with the train it came from, so the integrator reads no old train (car settle, 2026-12-23)");
		await sendBack(mixed);
		writeYard(w.stateDir, { v: 1, project: "acme", updated: at, writer: { session: INTEG, pid: 111, started: at }, trains: [] });
		const last = head("only.spec.ts"); assert.deepEqual((await receive(last, "light")).retained, { head: mixed, tier: "heavy" });
		// A slip returned before receipt has no effective weight to carry forward.
		const unknown = head("other.ts"), other = (h: string) => w.book.noteForward({ fwd: "e".repeat(16), from: COORD, to: [INTEG], text: slip({ head: h, tickets: "T-99", accept: "none" }) });
		other(unknown); await sendBack(unknown);
		const next = head("other.spec.ts"); other(next);
		const door = await w.integ.set({ state: "received", car: { head: next, project: "acme" }, fields: { train: CODE, departs: "next" } });
		assert.deepEqual([door.retained, door.bumped, w.book.viewOf("acme", "web", next)?.file.effectiveTier], [undefined, undefined, "light"], "a car no train carried is no retake");
	} finally { w.done(); }
});

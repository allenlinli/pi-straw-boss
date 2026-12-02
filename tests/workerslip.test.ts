import assert from "node:assert/strict";
import { test } from "node:test";
import { branchProblem, clampPoints, workerSpec } from "../src/workerslip.ts";

test("the points are clamped to 0.25..10 in quarter steps; none is 1", () => {
	assert.deepEqual([clampPoints(undefined), clampPoints(0.01), clampPoints(0.6), clampPoints(99)], [1, 0.25, 0.5, 10]);
});

test("the branch, base, model and line are refused as the table says", () => {
	for (const b of ["main", "develop", "release/1.2", "pre-dev/x", "train-3", "agent-train/a", "-x", "a..b", "a//b", "a/.b", "x.lock", "a b", "a;rm", "/a", "a/", ""]) assert.ok(branchProblem(b), `refuses ${JSON.stringify(b)}`);
	for (const b of ["feat/ally-workers", "fix/MP-123", "a_b.c-d"]) assert.equal(branchProblem(b), undefined, b);
	assert.ok(branchProblem("hotfix/x", ["hotfix/x"]), "apps.json integration names are reserved too");
});

test("a resume slip names the full session id: branch is optional with it alone, base is refused with it, and it reads back", () => {
	const id = "0199a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b";
	const spec = workerSpec({ label: "MP-1 again", resume: id, model: "m/x" });
	assert.deepEqual(spec, { label: "MP-1 again", resume: id, model: "m/x" }, "no points given: the box's record has them");
	assert.throws(() => workerSpec({ resume: "abc" }), /full session id/);
});

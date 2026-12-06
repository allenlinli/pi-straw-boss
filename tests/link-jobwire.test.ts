import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { dec, enc, str } from "../src/link/canon.ts";
import { CAPS_FEATURES, capsList } from "../src/link/holdertypes.ts";
import { decodeJob, encodeJob, JOB_CAP, JOB_LIMITS, type JobWire, refOk, SERVES_EVIDENCE } from "../src/link/jobwire.ts";
import { decodePlaintext, encodePlaintext, LIMITS } from "../src/link/kinds.ts";

// The job wire (docs/specs/2026-12-06-straw-link-later.md §0): a link job message rides the tower's ninth field, a tagged extension, with the fifth to eighth empty; a strict decode refuses what no
// reader should take; an eight-field tower still decodes as it did.

const ID = "00112233445566778899aabbccddeeff", SHA = "a".repeat(40);
const tower = (job: JobWire) => encodePlaintext("tower", { fromWorkspace: "", toWorkspace: "", replyExpected: false, text: "", job });

test("every op round trips in the tower's ninth field, the fields before it empty", () => {
	const gz = gzipSync(Buffer.from("line 1\nFailed! 3 failed\n"));
	const file = { name: "out", bytes: 24, sha256: createHash("sha256").update(gz).digest("hex"), gz, truncated: false };
	const all: JobWire[] = [
		{ op: "run", id: ID, kind: "job", name: "v3-unit", ref: "feat/link-jobs", why: "full unit gate", ticket: "MP-6610", tier: "high", by: "work-on" },
		{ op: "run", id: ID, kind: "evidence", name: "ws01-staging", query: "select 1;", why: "slip evidence", tier: "normal", by: "worker" },
		{ op: "queued", id: ID, position: 2, wait: "room" },
		{ op: "refused", id: ID, why: "that box declares no job x" },
		{ op: "result", id: ID, outcome: "fail", exit: 1, ms: 372_000, sha: SHA, line: "Failed! 3 failed, 812 passed", file },
		{ op: "result", id: ID, outcome: "timeout", ms: 10, line: "" },
		{ op: "cancel", id: ID }, { op: "list", id: ID },
		{ op: "listed", id: ID, names: [{ name: "v3-unit", kind: "job" }, { name: "ws01-staging", kind: "evidence" }] },
	];
	for (const m of all) {
		const plain = tower(m);
		assert.equal(dec(plain).length, 9, m.op);
		const got = decodePlaintext("tower", plain)!;
		assert.deepEqual(got.job, m, m.op);
		assert.deepEqual([got.awaitsReply, got.wait, got.pool, got.adjust], [undefined, undefined, undefined, undefined], "the empty fields before it are none");
	}
	const adjust = encodePlaintext("tower", { fromWorkspace: "", toWorkspace: "", replyExpected: false, text: "", adjust: { op: "refused", id: ID, why: "no" } });
	assert.equal(dec(adjust).length, 8);
	assert.deepEqual(decodePlaintext("tower", adjust)?.adjust, { op: "refused", id: ID, why: "no" }, "an eight-field tower still decodes");
	assert.equal(decodePlaintext("tower", adjust)?.job, undefined);
});

test("the strict decode: unknown ops and tags, a bad id, a ref that leads anywhere but a branch or a sha, a query on a job, a file on anything but a result, limits", () => {
	assert.throws(() => decodeJob(enc(str("rerun"), str(ID), str("{}"))), /op this build does not know/);
	assert.throws(() => decodeJob(enc(str("list"), str(ID.toUpperCase()), str("{}"))), /32 lowercase hex/);
	assert.throws(() => decodeJob(enc(str("list"), str(ID), str("{}"), Buffer.from("x"))), /only a result carries a file/);
	const run = (body: Record<string, unknown>) => decodeJob(enc(str("run"), str(ID), str(JSON.stringify({ kind: "job", name: "v3-unit", ref: "main", why: "w", tier: "normal", by: "m", ...body }))));
	assert.equal((run({}) as { ref: string }).ref, "main");
	for (const ref of ["../x", "-x", "a b", "a..b", "x.lock", "a//b", "@", "x@{1}", "a\nb", "/abs", "a/", "", "x".repeat(201)]) assert.throws(() => run({ ref }), /ref/, ref);
	assert.throws(() => run({ query: "select 1" }), /no query/);
	assert.throws(() => run({ name: "../x" }), /names its job/);
	assert.throws(() => run({ tier: "now" }), /tier/);
	assert.throws(() => decodeJob(enc(str("run"), str(ID), str(JSON.stringify({ kind: "evidence", name: "t", query: "x".repeat(JOB_LIMITS.query + 1), why: "", tier: "low", by: "" })))), /at most 65536 bytes/);
	assert.throws(() => decodeJob(enc(str("queued"), str(ID), str(JSON.stringify({ position: 1, wait: "later" })))), /room, approval, slot/);
	assert.throws(() => decodeJob(enc(str("result"), str(ID), str(JSON.stringify({ outcome: "ok", ms: 1 })))), /outcome/);
	assert.throws(() => encodeJob({ op: "result", id: ID, outcome: "pass", ms: 1, line: "", file: { name: "out", bytes: 1, sha256: "0".repeat(64), gz: Buffer.alloc(JOB_LIMITS.file + 1), truncated: true } }), /128|131072/);
	const tagged = encodePlaintext("tower", { fromWorkspace: "", toWorkspace: "", replyExpected: false, text: "" });
	assert.equal(decodePlaintext("tower", Buffer.concat([tagged, enc(str(""), enc(), enc(), enc(), enc(str("later"), str("x")))])), null, "a tag this build does not know");
	const long = decodeJob(enc(str("refused"), str(ID), str(JSON.stringify({ why: `a\nb${"x".repeat(500)}` })))) as { why: string };
	assert.equal(Buffer.byteLength(long.why), JOB_LIMITS.refused);
	assert.ok(!long.why.includes("\n"), "one line");
	assert.ok(refOk(SHA) && refOk("feat/link-jobs") && !refOk("HEAD^"));
});

test("caps: job.v1 only beside a job sink, serves:evidence only while it declares targets, inside the 32 a caps holds", () => {
	const base = { hello: true, unitStop: true, operate: true, waits: true, pool: true, capAdjust: true };
	assert.ok(!capsList(base).includes(JOB_CAP));
	assert.ok(capsList({ ...base, jobs: true }).includes(JOB_CAP) && !capsList({ ...base, jobs: true }).includes(SERVES_EVIDENCE));
	assert.ok(capsList({ ...base, jobs: true, evidence: true }).includes(SERVES_EVIDENCE));
	assert.ok(!capsList({ ...base, evidence: true }).includes(SERVES_EVIDENCE), "no evidence without the wire");
	assert.ok(CAPS_FEATURES.length + 1 <= LIMITS.capsFeatures, `${CAPS_FEATURES.length} features and hello`);
});

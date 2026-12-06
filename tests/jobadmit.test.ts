import assert from "node:assert/strict";
import { test } from "node:test";
import { admit, EVIDENCE_HOUR_MAX, EVIDENCE_OPEN_MAX, type JobLedger, type JobRequest, JOB_STALE_MS } from "../src/link/jobadmit.ts";
import type { JobPolicy, JobWire } from "../src/link/jobwire.ts";
import { DEVICES } from "./link/scenario.ts";

// The decision on a `run` (docs/specs/2026-12-06-straw-link-later.md §1 "The box takes it", §2 "The provider takes it") as a table: one row per refusal, in the spec's order, each with the verdict word the
// holder's log keeps; a redelivered run is answered again; the first failing check wins.

const { alice, carol } = DEVICES;
const job = { kind: "job" as const, name: "v3-unit", ref: "feat/x", why: "gate", tier: "normal" as const, by: "work-on" };
const evidence = { kind: "evidence" as const, name: "ws01", query: "select 1;", why: "slip", tier: "normal" as const, by: "worker" };
const policy: JobPolicy = { jobs: ["v3-unit"], evidence: { targets: ["ws01"], requesters: "team" } };
const ok: JobRequest = { member: true, selfAttended: false, senderAttended: true, level: "dispatch", ageMs: 1000, from: alice.id, run: job };
const empty: JobLedger = { open: 0, hour: 0 };
type Row = [Partial<JobRequest>, Partial<JobPolicy>, Partial<JobLedger>, string];
const verdict = (q: Partial<JobRequest>, p: Partial<JobPolicy> = {}, l: Partial<JobLedger> = {}) => ((v) => ("verdict" in v ? v.verdict : "ok" in v ? "ok" : "again"))(admit({ ...policy, ...p }, { ...ok, ...q }, { ...empty, ...l }));

test("a job is decided in the spec's order: member, unattended box, attended sender, dispatch, fresh, not held by another, declared, ref", () => {
	assert.deepEqual(admit(policy, ok, empty), { ok: true });
	const rows: Row[] = [
		[{ member: false }, {}, {}, "sender"],
		[{ selfAttended: true }, {}, {}, "attended-device"],
		[{ senderAttended: false }, {}, {}, "sender"],
		[{ level: "forward" }, {}, {}, "level"],
		[{ ageMs: JOB_STALE_MS + 1 }, {}, {}, "stale"],
		[{}, { heldBy: carol.id }, {}, "held"],
		[{ run: { ...job, name: "build" } }, {}, {}, "unknown"],
		[{ run: { ...job, ref: "../x" } }, {}, {}, "ref"],
	];
	for (const [q, p, l, want] of rows) assert.equal(verdict(q, p, l), want, JSON.stringify([q, p, l]));
	assert.equal(verdict({}, { heldBy: alice.id }), "ok", "held by the sender itself");
	assert.match((admit(policy, { ...ok, run: { ...job, name: "build" } }, empty) as { why: string }).why, /declares v3-unit/);
	assert.equal(verdict({ selfAttended: true, level: "none" }), "attended-device", "the first failing check wins");
});

test("evidence is decided as §2 says: served, requester policy, fresh, target declared (named in the refusal), size, open and hourly counts", () => {
	const e: Partial<JobRequest> = { selfAttended: true, senderAttended: false, level: "none", run: evidence };
	assert.equal(verdict(e), "ok", "an attended provider and a box sender at no trust: the box only asks");
	const rows: Row[] = [
		[e, { evidence: undefined }, {}, "unserved"],
		[e, { evidence: { targets: ["ws01"], requesters: [carol.id] } }, {}, "requester"],
		[{ ...e, ageMs: JOB_STALE_MS + 1 }, {}, {}, "stale"],
		[{ ...e, run: { ...evidence, name: "prod" } }, {}, {}, "unknown"],
		[{ ...e, run: { ...evidence, query: "" } }, {}, {}, "size"],
		[e, {}, { open: EVIDENCE_OPEN_MAX }, "rate"],
		[e, {}, { hour: EVIDENCE_HOUR_MAX }, "rate"],
	];
	for (const [q, p, l, want] of rows) assert.equal(verdict(q, p, l), want, JSON.stringify([q, p, l]));
	assert.match((admit(policy, { ...ok, ...e, run: { ...evidence, name: "prod" } }, empty) as { why: string }).why, /declares ws01/);
	assert.equal(verdict(e, { evidence: { targets: ["ws01"], requesters: [alice.id] } }), "ok", "a listed device");
});

test("a run this device already holds from the same sender gets its last answer again and is not decided twice", () => {
	const last: JobWire = { op: "queued", id: "a".repeat(32), position: 1, wait: "room" };
	assert.deepEqual(admit(policy, ok, { ...empty, existing: { from: alice.id, last } }), { again: last });
	assert.deepEqual(admit(policy, { ...ok, ageMs: JOB_STALE_MS + 1 }, { ...empty, existing: { from: alice.id, last } }), { again: last }, "a late copy of a run already answered is answered again");
});

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { writeHold } from "../src/hold.ts";
import { writeRun } from "../src/jobs/ledger.ts";
import { admit, EVIDENCE_HOUR_MAX, EVIDENCE_OPEN_MAX, type JobLedger, type JobRequest, JOB_STALE_MS, policyOf, QUEUE_MAX, stillAllowed } from "../src/link/jobadmit.ts";
import type { JobPolicy, JobWire } from "../src/link/jobwire.ts";
import { createJobs } from "../src/server/jobops.ts";
import { DEVICES } from "./link/scenario.ts";

// The decision on a `run` (docs/specs/2026-12-06-straw-link-later.md §1 "The box takes it", §2 "The provider takes it") as a table: one row per refusal, in the spec's order, each with the verdict word the
// holder's log keeps; a redelivered run is answered again; the first failing check wins. Then the policy, built in one place (`policyOf`, and the sink that feeds it this device's config, attendance
// and hold).

const { alice, carol } = DEVICES;
const job = { kind: "job" as const, name: "v3-unit", ref: "feat/x", why: "gate", tier: "normal" as const, by: "work-on" };
const evidence = { kind: "evidence" as const, name: "ws01", query: "select 1;", why: "slip", tier: "normal" as const, by: "worker" };
const policy: JobPolicy = { attended: false, jobs: ["v3-unit"], evidence: { targets: ["ws01"], requesters: "team" } };
const ok: JobRequest = { member: true, senderAttended: true, level: "dispatch", ageMs: 1000, from: alice.id, run: job };
const empty: JobLedger = { queued: 0, open: 0, hour: 0 };
type Row = [Partial<JobRequest>, Partial<JobPolicy>, Partial<JobLedger>, string];
const verdict = (q: Partial<JobRequest>, p: Partial<JobPolicy> = {}, l: Partial<JobLedger> = {}) => ((v) => ("verdict" in v ? v.verdict : "ok" in v ? "ok" : "again"))(admit({ ...policy, ...p }, { ...ok, ...q }, { ...empty, ...l }));

test("a job is decided in the spec's order: member, unattended box, attended sender, dispatch, fresh, not held by another, declared, ref, room in the queue", () => {
	assert.deepEqual(admit(policy, ok, empty), { ok: true });
	const rows: Row[] = [
		[{ member: false }, {}, {}, "sender"],
		[{}, { attended: true }, {}, "attended-device"],
		[{ senderAttended: false }, {}, {}, "sender"],
		[{ level: "forward" }, {}, {}, "level"],
		[{ ageMs: JOB_STALE_MS + 1 }, {}, {}, "stale"],
		[{}, { heldBy: carol.id }, {}, "held"],
		[{ run: { ...job, name: "build" } }, {}, {}, "unknown"],
		[{ run: { ...job, ref: "../x" } }, {}, {}, "ref"],
		[{}, {}, { queued: QUEUE_MAX }, "full"], // review RV-F004: 16 queued, the 17th is refused
	];
	for (const [q, p, l, want] of rows) assert.equal(verdict(q, p, l), want, JSON.stringify([q, p, l]));
	assert.equal(verdict({}, { heldBy: alice.id }), "ok", "held by the sender itself");
	assert.match((admit(policy, { ...ok, run: { ...job, name: "build" } }, empty) as { why: string }).why, /declares v3-unit/);
	assert.equal(verdict({}, {}, { queued: QUEUE_MAX - 1 }), "ok", "the 16th is queued");
	assert.equal((admit(policy, ok, { ...empty, queued: QUEUE_MAX }) as { why: string }).why, "this box queues 16 jobs at most");
	assert.equal(verdict({ level: "none" }, { attended: true }), "attended-device", "the first failing check wins");
});

test("evidence is decided as §2 says: served, requester policy, fresh, target declared (named in the refusal), size, open and hourly counts", () => {
	const e: Partial<JobRequest> = { senderAttended: false, level: "none", run: evidence };
	assert.equal(verdict(e, { attended: true }), "ok", "an attended provider and a box sender at no trust: the box only asks");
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
	assert.match((admit({ ...policy, attended: true }, { ...ok, ...e, run: { ...evidence, name: "prod" } }, empty) as { why: string }).why, /declares ws01/);
	assert.equal(verdict(e, { evidence: { targets: ["ws01"], requesters: [alice.id] } }), "ok", "a listed device");
});

test("a run this device already holds from the same sender gets its last answer again and is not decided twice", () => {
	const last: JobWire = { op: "queued", id: "a".repeat(32), position: 1, wait: "room" };
	assert.deepEqual(admit(policy, ok, { ...empty, existing: { from: alice.id, last } }), { again: last });
	assert.deepEqual(admit(policy, { ...ok, ageMs: JOB_STALE_MS + 1 }, { ...empty, existing: { from: alice.id, last } }), { again: last }, "a late copy of a run already answered is answered again");
	// review RV-F008: an id another sender's run holds is refused, never answered with that run's answer or recorded over it
	assert.deepEqual(admit(policy, ok, { ...empty, existing: { from: carol.id, last } }), { verdict: "id", why: "that request id is already in use on this device" });
	assert.equal(verdict({ run: evidence }, { attended: true }, { existing: { from: carol.id } }), "id");
});

test("the policy is built in one place: an attended device declares no jobs; an unattended one serves no evidence whatever its config says, and says why (review RV-F007)", () => {
	const declared = { jobs: ["v3-unit"], evidence: { targets: ["ws01"], requesters: "team" as const } };
	assert.deepEqual(policyOf({ attended: true, ...declared }), { policy: { attended: true, jobs: [], evidence: declared.evidence } });
	const box = policyOf({ attended: false, ...declared, heldBy: carol.id });
	assert.deepEqual(box.policy, { attended: false, jobs: ["v3-unit"], heldBy: carol.id });
	assert.match(box.withheld!, /unattended: a box gets no database access/);
	assert.deepEqual(policyOf({ attended: false, jobs: [], evidence: { targets: [], requesters: "team" } }), { policy: { attended: false, jobs: [] } }, "no targets: nothing withheld");
	assert.equal((admit(box.policy, { ...ok, run: evidence }, empty) as { verdict: string }).verdict, "unserved");
});

test("the sink feeds the policy this device's hold (review RV-F003) and attendance, logs a withheld evidence config once, and counts the jobs queued", () => {
	const root = mkdtempSync(join(tmpdir(), "psb-jobadmit-")), stateDir = join(root, "state"), logged: string[] = [];
	mkdirSync(stateDir, { recursive: true });
	try {
		let attended = false;
		const evidenceHandler = { names: () => ["ws01"], requesters: () => "team" as const, admit: () => ({ op: "refused" as const, id: "", why: "" }), stop: () => {}, decide: async () => ({ ok: true }) };
		const jobHandler = { names: () => ["v3-unit"], admit: () => ({ op: "refused" as const, id: "", why: "" }), stop: () => {} };
		const jobs = createJobs({ stateDir, now: Date.now, log: (e) => void logged.push(e), holder: () => undefined, attended: () => attended, deliver: { deliver: async () => "x" }, handlers: { job: jobHandler, evidence: evidenceHandler } });
		assert.deepEqual(jobs.sink.policy(), { attended: false, jobs: ["v3-unit"] });
		jobs.sink.policy();
		assert.deepEqual(logged, ["evidence-withheld"], "said once while it holds");
		writeHold(join(stateDir, "capacity"), { v: 1, at: Date.now(), held: { team: "t", device: carol.id, label: "carol", short: "c", by: "s", byName: "work-on", since: Date.now() } });
		assert.equal(jobs.sink.policy().heldBy, carol.id, "a box held by carol: a job from alice is refused as held");
		assert.equal(verdict({}, jobs.sink.policy()), "held");
		attended = true;
		assert.deepEqual(jobs.sink.policy().evidence, { targets: ["ws01"], requesters: "team" });
		for (let i = 0; i < 3; i++) writeRun(stateDir, { v: 1, id: String(i).repeat(32), kind: "job", team: "t", from: alice.id, fromLabel: "a", request: job, sentAt: 0, at: 0, state: i === 2 ? "running" : "queued" });
		assert.equal(jobs.sink.ledger(alice.id, "0".repeat(32)).queued, 2);
		assert.equal(jobs.sink.ledger(alice.id, "0".repeat(32)).existing?.from, alice.id);
	} finally { rmSync(root, { recursive: true, force: true }); }
});

test("a job taken earlier keeps passing admit's checks of its sender and the hold, read now (review RV2-F005)", () => {
	const q = { member: true, senderAttended: true, level: "dispatch", from: alice.id };
	assert.equal(stillAllowed({}, q), undefined);
	assert.equal(stillAllowed({ heldBy: alice.id }, q), undefined, "held by the sender itself");
	const rows: [Partial<typeof q>, { heldBy?: string }, string][] = [
		[{ member: false }, {}, "the sender is no longer an attended member of the team"],
		[{ senderAttended: false }, {}, "the sender is no longer an attended member of the team"],
		[{ level: "reply" }, {}, "this box no longer trusts the sender at dispatch"],
		[{}, { heldBy: carol.id }, "another controller holds this box now"],
	];
	for (const [change, policy, want] of rows) assert.equal(stillAllowed(policy, { ...q, ...change }), want, JSON.stringify(change));
	for (const [change, policy] of rows) assert.ok("verdict" in admit({ ...policy, attended: false, jobs: ["v3-unit"] }, { ...ok, ...change }, empty), "what revokes a job also refuses it");
});

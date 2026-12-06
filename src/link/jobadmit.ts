import { type JobPolicy, type JobRun, type JobWire, JOB_LIMITS, refOk } from "./jobwire.ts";

// Whether a device takes a `run` (docs/specs/2026-12-06-straw-link-later.md §1 "The box takes it", §2 "The provider takes it"): one pure decision over what the device declares (its policy), who asks
// (the request as the roster and this device's trust see it), and what its ledger already holds. The holder (holdjob.ts) asks it under its lock and the sink records only what it lets through. A
// requester's `why` is shown to whoever reads the request and grants nothing (the trust model): nothing here reads it.

/** A `run` older than this at the device that takes it is stale: the relay held it while the device slept for a day. */
export const JOB_STALE_MS = 24 * 3600_000;
/** An evidence requester's open requests and its requests in the last hour, at most; the jobs a box queues, at most. */
export const EVIDENCE_OPEN_MAX = 20, EVIDENCE_HOUR_MAX = 60, QUEUE_MAX = 16;

/** Who asks and what: a member of the team or not, the sender's attendance, the level this device trusts it at, the request's age at arrival, its device id, and the request. */
export interface JobRequest { member: boolean; senderAttended: boolean; level: string; ageMs: number; from: string; run: JobRun }
/** What this device's ledger holds for the request: a run already recorded under its id (its sender and the answer last sent), the jobs queued here, and the sender's open evidence requests and its requests in the last hour. */
export interface JobLedger { existing?: { from: string; last?: JobWire }; queued: number; open: number; hour: number }

/** What the device declares, as its config, its attendance and its hold give it. */
export interface PolicyInput { attended: boolean; jobs: string[]; evidence?: { targets: string[]; requesters: "team" | string[] }; heldBy?: string }
/**
 * The device's policy, built in this one place: jobs run on an unattended box only, so an attended device declares none; a box gets no database access (the boss's decision of 2026-12-06), so an
 * unattended device serves no evidence whatever its config declares, and `withheld` says why for its log.
 */
export function policyOf(i: PolicyInput): { policy: JobPolicy; withheld?: string } {
	const serves = i.evidence && i.evidence.targets.length ? i.evidence : undefined;
	const policy: JobPolicy = { attended: i.attended, jobs: i.attended ? [] : i.jobs, ...(serves && i.attended ? { evidence: serves } : {}), ...(i.heldBy !== undefined ? { heldBy: i.heldBy } : {}) };
	return { policy, ...(serves && !i.attended ? { withheld: "this device is unattended: a box gets no database access, so the evidence targets its config.json declares are not served" } : {}) };
}
/** Take it; answer again what was answered (a relay redelivery is never run twice); or refuse it, with the verdict word the log keeps and the reason the requester reads. */
export type JobVerdict = { ok: true } | { again: JobWire } | { verdict: string; why: string };

const no = (verdict: string, why: string) => ({ verdict, why });
/** The sender of a job: an attended teammate this box trusts at dispatch. */
const senderNo = (q: Pick<JobRequest, "senderAttended" | "level">) => !q.senderAttended ? no("sender", "a job is sent by an attended teammate (a controller)") : q.level !== "dispatch" ? no("level", "that box does not trust your device at dispatch, which a job needs") : undefined;
/** A box held by a controller takes jobs from that controller only. */
const heldNo = (policy: Pick<JobPolicy, "heldBy">, q: Pick<JobRequest, "from">) => (policy.heldBy !== undefined && policy.heldBy !== q.from ? no("held", "that box is held by another controller: its capacity is that device's") : undefined);
const REVOKED: Record<string, string> = { sender: "the sender is no longer an attended member of the team", level: "this box no longer trusts the sender at dispatch", held: "another controller holds this box now" };
/** Why a job taken earlier may no longer run (the runner's look at queued and running jobs): admit's own checks of the sender and the hold, read now; none when it still passes. */
export function stillAllowed(policy: Pick<JobPolicy, "heldBy">, q: Pick<JobRequest, "member" | "senderAttended" | "level" | "from">): string | undefined {
	const v = !q.member ? no("sender", "") : senderNo(q) ?? heldNo(policy, q);
	return v && REVOKED[v.verdict];
}

export function admit(policy: JobPolicy, q: JobRequest, ledger: JobLedger): JobVerdict {
	if (!q.member) return no("sender", "the sender is not a member of this team");
	if (ledger.existing && ledger.existing.from === q.from && ledger.existing.last) return { again: ledger.existing.last };
	if (ledger.existing) return no("id", "that request id is already in use on this device");
	if (q.run.kind === "job") {
		if (policy.attended) return no("attended-device", "that device is attended: jobs run on unattended boxes only");
		const sender = senderNo(q);
		if (sender) return sender;
		if (q.ageMs > JOB_STALE_MS) return no("stale", "the request reached the box over 24 hours after it was sent");
		const held = heldNo(policy, q);
		if (held) return held;
		if (!policy.jobs.includes(q.run.name)) return no("unknown", policy.jobs.length ? `that box declares no job ${q.run.name}; it declares ${policy.jobs.join(", ")}` : "that box declares no jobs (config.json jobs)");
		if (!refOk(q.run.ref)) return no("ref", "ref is a branch name or a 40-hex sha");
		if (ledger.queued >= QUEUE_MAX) return no("full", `this box queues ${QUEUE_MAX} jobs at most`);
		return { ok: true };
	}
	const ev = policy.evidence;
	if (!ev) return no("unserved", "that device serves no evidence (config.json evidence.targets)");
	if (ev.requesters !== "team" && !ev.requesters.includes(q.from)) return no("requester", "that device takes evidence requests from the devices its config lists, and yours is not one");
	if (q.ageMs > JOB_STALE_MS) return no("stale", "the request reached the device over 24 hours after it was sent");
	if (!ev.targets.includes(q.run.name)) return no("unknown", `no evidence target ${q.run.name} is declared there; it declares ${ev.targets.join(", ") || "none"}`);
	if (!q.run.query || Buffer.byteLength(q.run.query) > JOB_LIMITS.query) return no("size", `a query is at most ${JOB_LIMITS.query} bytes`);
	if (ledger.open >= EVIDENCE_OPEN_MAX) return no("rate", `your device has ${ledger.open} open requests there, ${EVIDENCE_OPEN_MAX} at most`);
	if (ledger.hour >= EVIDENCE_HOUR_MAX) return no("rate", `your device sent ${ledger.hour} requests there in the last hour, ${EVIDENCE_HOUR_MAX} at most`);
	return { ok: true };
}

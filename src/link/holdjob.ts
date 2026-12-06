import { shortId } from "./device.ts";
import { buildEnvelope, type Header } from "./envelope.ts";
import { JOB_CAP, JOB_LIMITS, type JobIn, type JobPolicy, type JobRun, type JobWire, refOk } from "./jobwire.ts";
import { encodePlaintext } from "./kinds.ts";
import type { RosterState } from "./roster.ts";
import type { HolderCore, TeamRun } from "./holdertypes.ts";
import type { HolderSend } from "./holdsend.ts";

// The holder's part of the job wire (jobwire.ts, docs/specs/2026-12-06-straw-link-later.md §0 to §2): a `run` is checked here, in the order the spec gives, before the server's sink takes it; a refusal goes
// back with its reason. A run this device already holds gets its last answer again (a relay redelivery is never run twice). Answers (`queued`, `refused`, `result`, `listed`) go to the sink, which tells
// the session that asked. Every message logs `job-in` with its verdict, never `why` or a query. A requester's `why` is shown to whoever reads the request and grants nothing (the trust model).

/** A `run` older than this at the device that takes it is stale: the relay held it while the device slept for a day. */
export const JOB_STALE_MS = 24 * 3600_000;
/** An evidence requester's open requests and its requests in the last hour, at most. */
export const EVIDENCE_OPEN_MAX = 20, EVIDENCE_HOUR_MAX = 60;

/** What the checks of one `run` read: this device, the sender as the roster and this device's trust see it, the request's age, and the device's policy. */
export interface RunFacts { selfAttended: boolean; member: boolean; senderAttended: boolean; level: string; ageMs: number; from: string; run: JobRun; policy: JobPolicy }
/** Why a `run` is refused, in the spec's order (§1 "The box takes it", §2 "The provider takes it"), with the verdict word the log keeps; none when it passes. */
export function runRefusal(f: RunFacts): { verdict: string; why: string } | undefined {
	const no = (verdict: string, why: string) => ({ verdict, why });
	if (!f.member) return no("sender", "the sender is not a member of this team");
	if (f.run.kind === "job") {
		if (f.selfAttended) return no("attended-device", "that device is attended: jobs run on unattended boxes only");
		if (!f.senderAttended) return no("sender", "a job is sent by an attended teammate (a controller)");
		if (f.level !== "dispatch") return no("level", "that box does not trust your device at dispatch, which a job needs");
		if (f.ageMs > JOB_STALE_MS) return no("stale", "the request reached the box over 24 hours after it was sent");
		if (f.policy.heldBy !== undefined && f.policy.heldBy !== f.from) return no("held", "that box is held by another controller: its capacity is that device's");
		if (!f.policy.jobs.includes(f.run.name)) return no("unknown", f.policy.jobs.length ? `that box declares no job ${f.run.name}; it declares ${f.policy.jobs.join(", ")}` : "that box declares no jobs (config.json jobs)");
		if (!refOk(f.run.ref)) return no("ref", "ref is a branch name or a 40-hex sha");
		return undefined;
	}
	const ev = f.policy.evidence;
	if (!ev) return no("unserved", "that device serves no evidence (config.json evidence.targets)");
	if (ev.requesters !== "team" && !ev.requesters.includes(f.from)) return no("requester", "that device takes evidence requests from the devices its config lists, and yours is not one");
	if (f.ageMs > JOB_STALE_MS) return no("stale", "the request reached the device over 24 hours after it was sent");
	if (!ev.targets.includes(f.run.name)) return no("unknown", `no evidence target ${f.run.name} is declared there; it declares ${ev.targets.join(", ") || "none"}`);
	if (!f.run.query || Buffer.byteLength(f.run.query) > JOB_LIMITS.query) return no("size", `a query is at most ${JOB_LIMITS.query} bytes`);
	const seen = f.policy.open(f.from);
	if (seen.open >= EVIDENCE_OPEN_MAX) return no("rate", `your device has ${seen.open} open requests there, ${EVIDENCE_OPEN_MAX} at most`);
	if (seen.hour >= EVIDENCE_HOUR_MAX) return no("rate", `your device sent ${seen.hour} requests there in the last hour, ${EVIDENCE_HOUR_MAX} at most`);
	return undefined;
}

export class HolderJob {
	private readonly c: HolderCore;
	private readonly sender: HolderSend;
	constructor(c: HolderCore, sender: HolderSend) { this.c = c; this.sender = sender; }

	/** Under the holder's lock: what goes back to the sender once the lock is let go. */
	take(run: TeamRun, roster: RosterState, header: Header, m: JobWire): JobWire[] {
		const sink = this.c.o.jobs, member = roster.members.get(header.from);
		const base: JobIn = { team: run.team, from: header.from, fromLabel: member?.label ?? shortId(header.from), fromAttended: member?.attended === true, level: this.c.o.config().trust.get(header.from) ?? "none", sentAt: header.ts, message: m };
		const log = (verdict: string) => this.c.o.store.log({ event: "job-in", team: run.team, from: header.from, op: m.op, id: m.id.slice(0, 8), ...(m.op === "run" ? { kind: m.kind, name: m.name } : {}), verdict });
		if (!sink) return (log("unhandled"), m.op === "run" || m.op === "list" ? [{ op: "refused", id: m.id, why: "that device's build takes no link jobs" }] : []);
		try {
			if (m.op === "queued" || m.op === "refused" || m.op === "result" || m.op === "listed") return (log("answer"), sink.answered(base), []);
			if (!member) return (log("sender"), []);
			if (m.op === "list") {
				const p = sink.policy(), names = [...(this.c.o.attended?.() ?? true ? [] : p.jobs.map((name) => ({ name, kind: "job" as const }))), ...(p.evidence?.targets ?? []).map((name) => ({ name, kind: "evidence" as const }))];
				return (log("listed"), [{ op: "listed", id: m.id, names }]);
			}
			if (m.op === "cancel") {
				const reply = sink.cancel(base);
				return (log(reply ? reply.op : "unknown"), reply ? [reply] : []);
			}
			const again = sink.known(header.from, m.id);
			if (again) return (log("again"), [again]);
			const no = runRefusal({ selfAttended: this.c.o.attended?.() ?? true, member: true, senderAttended: member.attended === true, level: base.level, ageMs: this.c.now() - header.ts, from: header.from, run: m as Extract<JobWire, { op: "run" }>, policy: sink.policy() });
			if (no) return (log(no.verdict), [{ op: "refused", id: m.id, why: no.why }]);
			const reply = sink.take(base);
			return (log(reply.op), [reply]);
		} catch (error) {
			this.c.o.store.log({ event: "job-failed", team: run.team, error: (error as Error).message.slice(0, 200) });
			return m.op === "run" ? [{ op: "refused", id: m.id, why: "that device could not record the request" }] : [];
		}
	}
	/** One job message to a teammate, queued as a `tower` (its ninth field). A request goes only to a device whose fresh `caps` list `job.v1` (an older build would drop a nine-field tower); an answer goes to the device that sent the request, which spoke the wire then, whatever its caps say now (a day-long job outlives them). */
	async send(team: string, device: string, message: JobWire): Promise<void> {
		const run = this.c.runs().get(team), self = this.c.device();
		if (!run || run.dead || !this.c.running() || !self) throw new Error("That team is not running on this device");
		const { state } = this.c.loadTeam(team);
		if (!state.members.has(device) || device === self.keys.id) throw new Error("That device is not a teammate");
		if ((message.op === "run" || message.op === "list" || message.op === "cancel") && !this.sender.capsOf(run, device).includes(JOB_CAP)) throw new Error(`That device takes no link jobs: its fresh caps list no ${JOB_CAP} (an older pi-straw-boss, or not heard from for 2 hours)`);
		await run.outbox.submit((seq) => {
			const { state: now } = this.c.loadTeam(team), key = now.keys.get(now.epoch);
			if (!key) throw new Error(`This device holds no key for epoch ${now.epoch}`);
			return buildEnvelope({ team: run.teamId, epoch: now.epoch, teamKey: key, head: now.head, from: self.keys, seq, ts: this.c.now(), kind: "tower", to: [device], plaintext: encodePlaintext("tower", { fromWorkspace: "", toWorkspace: "", replyExpected: false, text: "", job: message }) });
		});
	}
}

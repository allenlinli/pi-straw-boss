import { shortId } from "./device.ts";
import { buildEnvelope, type Header } from "./envelope.ts";
import { admit } from "./jobadmit.ts";
import { JOB_CAP, type JobIn, type JobRun, type JobWire } from "./jobwire.ts";
import { encodePlaintext } from "./kinds.ts";
import type { RosterState } from "./roster.ts";
import type { HolderCore, TeamRun } from "./holdertypes.ts";
import type { HolderSend } from "./holdsend.ts";

// The holder's part of the job wire (jobwire.ts, docs/specs/2026-12-06-straw-link-later.md §0 to §2): a `run` is decided here (jobadmit.ts `admit`) before the server's sink takes it; a refusal goes
// back with its reason. A run this device already holds gets its last answer again (a relay redelivery is never run twice). Answers (`queued`, `refused`, `result`, `listed`) go to the sink, which tells
// the session that asked. Every message logs `job-in` with its verdict, never `why` or a query. A requester's `why` is shown to whoever reads the request and grants nothing (the trust model).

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
			const v = admit(sink.policy(), { selfAttended: this.c.o.attended?.() ?? true, member: true, senderAttended: member.attended === true, level: base.level, ageMs: this.c.now() - header.ts, from: header.from, run: m as JobRun }, sink.ledger(header.from, m.id));
			if ("again" in v) return (log("again"), [v.again]);
			if ("why" in v) return (log(v.verdict), [{ op: "refused", id: m.id, why: v.why }]);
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

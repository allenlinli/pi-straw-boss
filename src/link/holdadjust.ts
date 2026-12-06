import { ADJUST_CAP, type AdjustWire } from "./capwire.ts";
import { shortId } from "./device.ts";
import { buildEnvelope, type Header } from "./envelope.ts";
import { encodePlaintext } from "./kinds.ts";
import type { RosterState } from "./roster.ts";
import { type HolderCore, STOP_MAX_AGE_MS, type TeamRun } from "./holdertypes.ts";
import type { HolderSend } from "./holdsend.ts";

// The holder's part of a box's worker cap moved across devices (capwire.ts, the boss's decision A2): the box takes a `set` only with the checks of a remote stop (this device unattended, the sender an
// attended member it trusts at `dispatch` now, the request no older than 15 minutes) and hands it to the server's sink, which applies it; a refusal goes back with its reason. The controller hands a box's
// answer to the sink, which tells the main that asked. Every message logs `cap-adjust-in` with its verdict, never the reason text.

export class HolderAdjust {
	private readonly c: HolderCore;
	private readonly sender: HolderSend;
	constructor(c: HolderCore, sender: HolderSend) { this.c = c; this.sender = sender; }

	/** Under the holder's lock: what goes back to the sender once the lock is let go. */
	take(run: TeamRun, roster: RosterState, header: Header, m: AdjustWire): AdjustWire[] {
		const sink = this.c.o.capAdjust, member = roster.members.get(header.from), base = { team: run.team, from: header.from, fromLabel: member?.label ?? shortId(header.from), message: m };
		const log = (verdict: string) => this.c.o.store.log({ event: "cap-adjust-in", team: run.team, from: header.from, op: m.op, id: m.id.slice(0, 8), verdict });
		if (m.op !== "set") {
			log(sink ? "answer" : "unhandled");
			return void sink?.answered(base), [];
		}
		const refuse = (verdict: string, why?: string): AdjustWire[] => (log(verdict), why ? [{ op: "refused", id: m.id, why }] : []);
		if (this.c.o.attended?.() ?? true) return refuse("attended-device", "that device is attended: its own boss sets its capacity");
		if (!member || !member.attended) return refuse("sender");
		if (this.c.o.config().trust.get(header.from) !== "dispatch") return refuse("level", "that box does not trust your device at dispatch, which a capacity adjustment needs");
		if (this.c.now() - header.ts > STOP_MAX_AGE_MS) return refuse("stale", "the request reached the box over 15 minutes after it was sent");
		if (!sink) return refuse("unhandled", "that box's build takes no capacity adjustments");
		try {
			const reply = sink.take(base);
			return (log(reply.op), [reply]);
		} catch (error) {
			this.c.o.store.log({ event: "cap-adjust-failed", team: run.team, error: (error as Error).message.slice(0, 200) });
			return refuse("failed", "the box could not write its adjustment");
		}
	}
	/** One adjust message to a teammate, queued as a `tower` (its eighth field). A `set` goes only to a device whose fresh `caps` list `cap.adjust` (an older build would drop an eight-field tower). */
	async send(team: string, device: string, message: AdjustWire): Promise<void> {
		const run = this.c.runs().get(team), self = this.c.device();
		if (!run || run.dead || !this.c.running() || !self) throw new Error("That team is not running on this device");
		const { state } = this.c.loadTeam(team);
		if (!state.members.has(device) || device === self.keys.id) throw new Error("That device is not a teammate");
		if (message.op === "set" && !this.sender.capsOf(run, device).includes(ADJUST_CAP)) throw new Error(`That box takes no capacity adjustments: its fresh caps list no ${ADJUST_CAP} (an older pi-straw-boss, or not heard from for 2 hours)`);
		await run.outbox.submit((seq) => {
			const { state: now } = this.c.loadTeam(team), key = now.keys.get(now.epoch);
			if (!key) throw new Error(`This device holds no key for epoch ${now.epoch}`);
			return buildEnvelope({ team: run.teamId, epoch: now.epoch, teamKey: key, head: now.head, from: self.keys, seq, ts: this.c.now(), kind: "tower", to: [device], plaintext: encodePlaintext("tower", { fromWorkspace: "", toWorkspace: "", replyExpected: false, text: "", adjust: message }) });
		});
	}
}

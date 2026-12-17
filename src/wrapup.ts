import { wrapFlow, type WrapDelivery, type WrapRequest } from "./pool/wrapflow.ts";
import type { WrapMode } from "./pool/backlog.ts";
import type { Here } from "./heremark.ts";
import { mainName } from "./closeoutrule.ts";
import type { NormalEnd } from "./closing.ts";
import { Type } from "typebox";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { armWake, idleClock as clockOf, idleWake, idleWakes } from "./idlewake.ts";
import { engaged, watchEngaged } from "./engaged.ts";
import { heldHere } from "./hold.ts";
import { HELD_NUDGE, NUDGE_TEXT, WORKER_NUDGE, WRAP_DESCRIPTION } from "./moments.ts";
import type { Reach } from "./reach.ts";
import { noteLedger } from "./server/ledger.ts";
import type { Control } from "./closemain.ts";
import { dropWrapped, markWrapped } from "./roles.ts";
import { ENTRY, type Kit } from "./state.ts";
import { createProbe, type ProbeDeps } from "./stillruns.ts";

// Idle wrap-up (docs/specs/2026-11-25-idle-wrap-up.md, part 1; boss 2026-11-25): a coordinator or integrator main that entered sb's workflow (engaged.ts; boss 2026-12-05) idle 30 minutes is asked once whether its work is done (the nudge, an idle wake of idlewake.ts),
// and `boss_wrap` asks the boss in this pane before it reports and closes the session as /boss close does. Auto mode and unattended devices approve without a dialog unless the main has unclaimed pool posts without a future deadline.
// A standing main has no end, so no nudge and no boss_wrap: its own wake (idlewake.ts `armWake`) tells it to re-arm what it minds. Each call is a `wrap` event of the ledger (server/ledger.ts).

export const CLOSE_WRAPPED = "boss_close_wrapped", CLOSE_WRAPPED_DESCRIPTION = "Close a main of this device, of any workspace, that sent its wrap milestone (boss_wrap) but is still open: asks it to quit as /boss close would. Refused for a main that sent none, and while it has a running turn, a queued message, an open dialog, a monitor, or a subagent.";
export const IDLE_MS = 30 * 60_000, WORKER_IDLE_MS = 15 * 60_000, SUMMARY_MAX = 800, WRAP_MESSAGE = "straw-boss-wrap";

/** The nudge's idle clock (idlewake.ts). */
export const idleClock = (now: () => number, idleMs = IDLE_MS) => clockOf(now, idleMs);

export interface WrapDeps extends ProbeDeps {
	here: Here;
	reach: Pick<Reach, "callTower" | "send">;
	flushMoves(cwd: string): string;
	closeSelf(keepPane: boolean, normal?: NormalEnd): string | undefined;
	duty(): string;
	remote(): boolean;
	/** Whether a person sits at this device (link/runtime.ts `attended`); an unattended device has no boss to ask, so boss_wrap approves without a dialog (boss 2026-12-02). */
	attended?(): boolean;
	/** The close-main channel (closemain.ts): `register` so this main's tower or the device's standing main may close it after its milestone, and `closeMain` for boss_close_wrapped. */
	control?: Pick<Control, "register" | "closeMain">;
	/** Looked at first each minute (rotclose.ts): true when this session is an old main that handed over, which gets no nudge. */
	first?(ctx: ExtensionContext): Promise<boolean>;
}

export function createWrapUp(kit: Kit, d: WrapDeps) {
	const { pi, cfg, s, me, role, guiDir } = kit, name = () => mainName([pi.getSessionName(), s.ownName, s.info.tab], me()), held = () => heldHere(guiDir, cfg.now()) !== undefined; // a held box words the nudge and the wake apart (docs/specs/2026-11-26-device-hold.md)
	const note = (why: string) => noteLedger(guiDir, { kind: "wrap", id: me(), session: me(), workspace: s.at?.workspaceId, why }, cfg.now(), (text) => kit.tell(text, "warning"));
	const noted = <T extends { details: unknown }>(how: Promise<T>) => how.then((r) => { const o = r.details as { wrapped?: boolean; auto?: boolean }; note(o.wrapped ? (o.auto ? "auto-wrapped" : "wrapped") : "refused"); return r; }, (error: unknown) => { note("refused"); throw error; });
	const probe = createProbe({ cfg, s, me }, d); // what still runs for this session (stillruns.ts)
	const nudge = idleWake(cfg.now, { idleMs: IDLE_MS, eligible: () => (d.duty() === "coordinator" || d.duty() === "integrator") && engaged(kit), ready: async () => !(await probe.nudge()).length, customType: WRAP_MESSAGE, text: () => (held() ? HELD_NUDGE : NUDGE_TEXT), underAuto: true });
	const worker = idleWake(cfg.now, { idleMs: WORKER_IDLE_MS, eligible: () => d.duty() === "worker", ready: async () => !(await probe.strict()).length, customType: WRAP_MESSAGE, text: WORKER_NUDGE, underAuto: true, forLink: true });
	watchEngaged(kit); // the nudge waits for the session to enter sb's workflow (engaged.ts; boss 2026-12-05)
	const look = idleWakes(kit, [nudge, armWake(cfg.now, d.duty, probe, held), worker], d.first);

	/** Why this call may not wrap up at all, in the order the checks run; `text` is the summary as one line. */
	const refusal = (text: string, command = false): string | undefined => {
		if (s.isTower || role() === "tower") return "A tower does not wrap up: it ends with its runs";
		if (role() === "train") return "A train does not wrap up: it ends with its milestone report and the tower closes it";
		if (role() !== "main") return "Only a tab's main agent wraps up; a chatter's work ends with its main's";
		if (s.remoteOrigin || d.remote()) return "A teammate's turn cannot wrap up this main";
		if (d.duty() === "standing") return "A standing main has no end: only the boss closes it (/boss close)";
		if (d.duty() === "worker") return "A worker ends with its one call_tower why: milestone, its final report: the tower closes it then";
		if (s.openedBy?.startsWith("link:")) return `A main opened for a teammate's device (${s.openedBy.slice(0, 40)}) is closed by that device's stop or the tower, not by ${command ? "/boss wrap" : "boss_wrap"}`;
		if (s.closing) return "This session is already closing";
		if (!text || text.length > SUMMARY_MAX) return `summary is required: one paragraph of 1 to ${SUMMARY_MAX} characters`;
	};
	/** Approved and nothing runs: the milestone, the opener, the board, the close. */
	const finish = async (text: string, auto: boolean, unattended = false, cleanup?: string, delivery?: WrapDelivery) => {
		const { saved, command } = delivery ?? {};
		const line = `${name()} (session ${me()}) wrapped up, ${unattended ? "the unattended device approving" : auto ? "auto mode approving" : "the boss agreeing"}: ${text}`;
		try { await d.reach.callTower(line, undefined, false, "milestone"); } catch (error) {
			const retry = saved ? `${saved} Retry ${command ? "/boss wrap save with the same summary" : "the same request"}.` : `Try ${command ? "/boss wrap" : "boss_wrap"} again later.`;
			return reply(`The tower did not take the wrap-up milestone (${(error as Error).message}): nothing closed. ${retry}`, { wrapped: false });
		}
		const sent = (reason: string) => reply(`Milestone sent to the tower, but the session did not close: ${reason}. ${saved ?? ""} Resolve the blocker and use /boss close; do not send the milestone again.`, { wrapped: false });
		try {
			delivery?.accepted();
			if (delivery) await delivery.verify();
			// Only a main whose milestone was accepted may be closed by the tower or standing main.
			pi.appendEntry(ENTRY, { wrapped: (s.saved.wrapped = cfg.now()) });
			if (s.file) try { markWrapped(guiDir, s.file, s.saved.wrapped); } catch { /* the entry above keeps it for the next record this session writes */ }
			try { d.control?.register(); } catch { /* no pi-intercom channel: the close is asked and goes unanswered, and says so */ }
			const opener = s.openedBy && !s.openedBy.includes(":") ? s.openedBy : undefined;
			const told = opener ? (await d.reach.send(opener, line).catch(() => ({ status: "failed" }))).status === "sent" : undefined;
			if (opener && delivery) await delivery.verify();
			const refused = d.closeSelf(false, "wrap"); // a normal end: no close-out (closing.ts)
			if (refused) throw new Error(refused);
			const closing = command ? ". This pane is closing." : ": your board line goes with this session, which quits when this turn ends and its pane closes: end your turn now.";
			return reply(`Wrapped up: the tower has your summary${opener ? (told ? ", and so does the session that asked for this main" : `; the session that asked for this main (${opener}) did not take it`) : ""}${closing}${cleanup ? `\n${cleanup}` : ""}`, { wrapped: true, ...(auto && { auto }) });
		} catch (error) {
			if (s.saved.wrapped) dropWrapped({ pi, s, guiDir });
			return sent((error as Error).message);
		}
	};

	const flow = wrapFlow(kit, { ...d, probe, name, refusal, finish, hold: () => nudge.clock.hold() });
	let closer = false, wrapping = false;
	const wrap = async (c: ExtensionContext, request: WrapRequest, signal?: AbortSignal) => {
		if (wrapping) throw new Error("A wrap is already in progress");
		wrapping = true;
		try {
			const result = flow(c, request, signal);
			return await (request.backlog === "preview" && request.mode === undefined ? result : noted(result));
		} finally { wrapping = false; }
	};
	// RV-F001: a turn after the wrap's is new work: the main is no longer done, and the mark goes.
	pi.on("agent_start", () => dropWrapped({ pi, s, guiDir }));
	// boss_close_wrapped is registered with the net tools and active only for a standing main (as sb_ward follows its role, wardtool.ts).
	pi.on("before_agent_start", () => {
		if (!closer) return;
		const active = pi.getActiveTools(), want = role() === "main" && !s.isTower && d.duty() === "standing" ? [...new Set([...active, CLOSE_WRAPPED])] : active.filter((n) => n !== CLOSE_WRAPPED);
		if (want.length !== active.length) pi.setActiveTools(want);
	});
	return {
		look, refusal,
		async command(c: ExtensionContext, mode: WrapMode, summary?: string) {
			const result = await wrap(c, { command: true, mode, summary }, c.signal);
			kit.tell(result.content[0]!.text);
		},
		/** What still runs for this session: a dialog, monitor, loop, watch, or subagent, or a pane Herdr shows blocked; a read that fails counts as running. */
		running: probe.strict,
		/** The same reads split for boss_rotate: the awaits, then a verdict with no await (stillruns.ts). */
		probe,
		/** `boss_wrap`, with the net tools of a joined session that is no tower. */
		addTool() {
			pi.registerTool({
				name: "boss_wrap", label: "boss_wrap", description: WRAP_DESCRIPTION,
				executionMode: "sequential",
				parameters: Type.Object({ summary: Type.String(), mode: Type.Optional(Type.Unsafe<WrapMode>(Type.String({ enum: ["save", "leave"] }))), backlog: Type.Optional(Type.String()) }),
				execute: (_id, { summary, mode, backlog }, signal, _update, c) => wrap(c, { summary, mode, backlog }, signal),
			});
			if (closer || !d.control) return;
			closer = true;
			const control = d.control;
			pi.registerTool({
				name: CLOSE_WRAPPED, label: CLOSE_WRAPPED, description: CLOSE_WRAPPED_DESCRIPTION, defaultActive: false,
				parameters: Type.Object({ main: Type.String({ description: "The main's intercom name or session id." }) }),
				execute: async (_id, { main }) => {
					if (s.isTower || role() !== "main" || d.duty() !== "standing") throw new Error("Only the device's standing main closes a wrapped main; a tower uses boss_close_main");
					if (s.remoteOrigin || d.remote()) throw new Error("A teammate's turn cannot close a main of this device");
					control.register();
					const closed = await control.closeMain(main.trim(), { wrapped: true });
					return reply(closed.text, closed);
				},
			});
		},
	};
}
const reply = (text: string, details: unknown) => ({ content: [{ type: "text" as const, text }], details });
export type WrapUp = ReturnType<typeof createWrapUp>;

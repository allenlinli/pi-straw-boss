import { bodyOf } from "../header.ts";
import type { Pane, Session } from "../herdr.ts";
import { INTEGRATOR } from "../integrator.ts";
import { clean } from "../board.ts";
import { handedOf } from "../carwait.ts";
import { type DirectCall, derivedId, directLine, sendOf } from "./towerdirect.ts";
import { deliveryId } from "./towerseen.ts";

// A car notice an integrator hands the tower because sb cannot confirm its coordinator was told (carwait.ts `handedWord`), delivered by code (docs/specs/2026-12-02-tower-direct.md §3, 3.3): to the coordinator
// when it is live, else to the live session its work went on to (a rotation or a handover, peertargets.ts `successorOf`); the tower wakes only when neither is.

type Net = { sessions: Session[]; ps: Pane[] };

/** What the notice path reads: the net, the send under the tower identity that its target must confirm, a coordinator's successor, and the route tables' witness of a main opened for a device. */
export interface NoticeDeps {
	read(): Promise<Net>;
	post(to: string, text: string, dlv: string): Promise<{ status: string; code?: string; detail?: string }>;
	successor(coordinator: string): string;
	openedAnywhere?(session: string): string | undefined;
}

/** Whether a body is an integrator's hand-over of a car notice, which the direct path takes. */
export const isHandedNotice = (body: string) => handedOf(body) !== undefined;

const cut = (text: string, n: number) => text.replace(/\s+/g, " ").trim().slice(0, n);

/**
 * The notice an integrator could not confirm, sent by code: its sender must be a main of kind integrator of this computer by the broker's id (its pane's role and kind, no device's token, no route table's witness), and the
 * notice goes as a `tower_reply` under the tower identity to the coordinator, or to the live session that took its work over, under a delivery id made from the call's id, so a retry is one delivery there. Marked seen
 * only after the send or the queue; the integrator hears where it went.
 */
export async function directNotice(d: NoticeDeps, c: DirectCall): Promise<boolean> {
	const handed = handedOf(bodyOf(c.message.text))!;
	const fallback = (why: string, note: string) => (c.queue(`sb could not tell it itself: ${note} Handle it as before: tell that coordinator the notice with tower_reply, or find its owner.`), directLine(c, "notice", "fallback", why), true);
	const net = await d.read().catch((cause: Error) => cause);
	if (net instanceof Error) return fallback("net", `the net could not be read (${cut(net.message, 80)}).`);
	const paneOf = (id: string) => net.ps.find((p) => p.pane_id === net.sessions.find((s) => s.id === id)?.herdrLocation?.paneId);
	const pane = paneOf(c.from.id), by = pane?.tokens?.sb_opened_by;
	if (pane?.tokens?.sb_role !== "main" || pane.tokens.sb_duty !== INTEGRATOR || (typeof by === "string" && by.startsWith("link:")) || d.openedAnywhere?.(c.from.id) !== undefined) return fallback("sender", "its sender is no integrator of this computer.");
	const live = (id: string) => net.sessions.some((s) => s.id === id);
	const next = d.successor(handed.coordinator), to = live(handed.coordinator) ? handed.coordinator : next !== handed.coordinator && live(next) ? next : undefined;
	if (!to) return fallback("none", `neither coordinator ${clean(handed.coordinator, 80)} nor a session that took its work over is live.`);
	if (d.openedAnywhere?.(to) !== undefined || ((t) => typeof t === "string" && t.startsWith("link:"))(paneOf(to)?.tokens?.sb_opened_by)) return fallback("peer", `${to} was opened for a teammate's device.`);
	const integ = `${clean(c.from.name ?? c.from.id, 40)} (session ${c.from.id})`;
	const text = `sb: ${integ} could not confirm that this car notice${to === handed.coordinator ? "" : ` for coordinator ${handed.coordinator}, whose work you took over,`} reached you: ${handed.line}`;
	const sent = await d.post(to, text, deliveryId(derivedId(c.message.id), sendOf("tower_reply", to, text, { reply: false }))).catch((cause: Error) => ({ status: "failed", code: "error", detail: cause.message }));
	if (sent.status !== "sent") return fallback(sent.code ?? sent.status, `${to} did not take it (${cut(`${sent.code ?? sent.status} ${sent.detail ?? ""}`, 160)}).`);
	c.seen();
	directLine(c, "notice", "delivered", to);
	void c.reply(`sb: told ${to === handed.coordinator ? `coordinator ${to}` : `session ${to}, which took over coordinator ${handed.coordinator}'s work,`} the notice of car ${handed.ticket}. No tower run woke.`).catch(() => undefined);
	return true;
}

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { createHash } from "node:crypto";
import { bodyOf, fieldsOf } from "./headerfields.ts";

// The receiving end of a tower's idempotent sends (docs/specs/2026-11-29-tower-delivery.md, (b)), in every pi of this computer that is no subagent child: a main, an integrator, a member. A send that settles a tower's event carries the
// event's delivery id (`dlv=` in its header), and a second try of that delivery (the next run's, after a return, a park, or a restart) carries the same one. pi-intercom injects each message as an `intercom_message` and has no
// inbound hook, so the context the model reads is where the copy goes: the first message from a sender with an id is kept, and a later one with another broker message id and the same text under the header reads as one line saying it
// is a second delivery. The same id with other text is no second delivery (MIDRUN4-F010): it is kept as it came.
// The first carrier of each pair is kept in the session (`sb-delivery` entries), so a compaction that folds it away does not make the next copy new. 24 hours and 500 pairs per session.

export const DELIVERY_ENTRY = "sb-delivery";
const KEEP_MS = 24 * 3600_000, MAX = 500, DLV = /^[0-9a-f]{16}$/;
interface Row { from: string; dlv: string; text: string; message: string; at: number }
const key = (r: Pick<Row, "from" | "dlv" | "text">) => `${r.from}\n${r.dlv}\n${r.text}`;
/** The sender, delivery id, hash of the text under the header, and broker message id of an injected intercom message that carries one. */
export function carrier(m: unknown): Omit<Row, "at"> | undefined {
	const x = m as { customType?: unknown; details?: { from?: { id?: unknown }; bodyText?: unknown; message?: { id?: unknown; content?: { text?: unknown } } } } | null;
	if (x?.customType !== "intercom_message") return undefined;
	const text = x.details?.message?.content?.text ?? x.details?.bodyText, from = x.details?.from?.id, message = x.details?.message?.id;
	const dlv = typeof text === "string" ? fieldsOf(text)?.dlv : undefined;
	return dlv && DLV.test(dlv) && typeof from === "string" && typeof message === "string" ? { from, dlv, text: createHash("sha256").update(bodyOf(text as string)).digest("hex").slice(0, 16), message } : undefined;
}
export const secondDelivery = (dlv: string) => `(sb: a second delivery, dlv=${dlv}, of a message this session already has above. It is the same delivery: nothing to do for it.)`;

export function registerDeliverySeen(pi: Pick<ExtensionAPI, "on" | "appendEntry">, now: () => number = Date.now): void {
	const first = new Map<string, Row>();
	const keep = (row: Row) => {
		first.set(key(row), row);
		for (const [k, r] of first) if (first.size > MAX || now() - r.at > KEEP_MS) first.delete(k);
	};
	pi.on("session_start", (_event, ctx: ExtensionContext) => {
		first.clear();
		for (const e of ctx.sessionManager.getEntries()) {
			const d = (e as { type?: string; customType?: string; data?: Partial<Row> }).type === "custom" && (e as { customType?: string }).customType === DELIVERY_ENTRY ? (e as { data?: Partial<Row> }).data : undefined;
			if (d && typeof d.from === "string" && typeof d.dlv === "string" && typeof d.text === "string" && typeof d.message === "string" && typeof d.at === "number" && now() - d.at <= KEEP_MS) keep(d as Row);
		}
	});
	pi.on("context", (event) => {
		let changed = false;
		const messages = event.messages.map((m) => {
			const c = carrier(m);
			if (!c) return m;
			const had = first.get(key(c));
			if (!had) {
				const row = { ...c, at: now() };
				keep(row);
				pi.appendEntry(DELIVERY_ENTRY, row);
				return m;
			}
			if (had.message === c.message) return m;
			changed = true;
			return { ...m, content: secondDelivery(c.dlv) } as typeof m;
		});
		return changed ? { messages } : undefined;
	});
}

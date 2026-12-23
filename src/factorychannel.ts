import { randomUUID } from "node:crypto";
import { waitFor } from "./herdr.ts";
import { type Kit, REGISTER } from "./state.ts";

type Op = "wrap-request" | "factory-ready" | "factory-take" | "factory-note";
type Event = { type: string; fromSessionId?: string; payload?: Record<string, unknown> };
interface Pending { from: string; result?: { accepted: boolean; reason?: string } }

/** Boss-opened mains never listen for close requests. Keep this channel separate: a frame on it can wake a main or deliver a handoff, never close a pane. Only the packet key crosses the capable audience. */
export function factoryChannel({ pi, cfg, me }: Kit) {
	let channel: { publish(payload: unknown, options: { audience: "capable" }): void } | undefined;
	const answers = new Map<string, Pending>(), handlers = new Map<Op, (from: string, key: string) => Promise<void>>();
	const send = (payload: object) => channel?.publish({ version: 1, ...payload }, { audience: "capable" });
	const onEvent = (event: Event) => {
		const p = event.payload, from = event.fromSessionId;
		if (event.type !== "message" || !from || p?.version !== 1 || p.to !== me() || typeof p.id !== "string" || p.id.length > 64) return;
		if (p.op === "result") {
			const a = answers.get(p.id);
			if (a?.from === from && !a.result && typeof p.accepted === "boolean") a.result = { accepted: p.accepted, ...(typeof p.reason === "string" && { reason: p.reason.slice(0, 300) }) };
			return;
		}
		const handle = handlers.get(p.op as Op);
		if (!handle || typeof p.key !== "string") return;
		const reply = (reason?: string) => send({ op: "result", to: from, id: p.id, accepted: !reason, reason });
		void handle(from, p.key).then(() => reply(), e => reply(String(e).slice(0, 300))).catch(() => {});
	};
	return {
		register() {
			if (!channel) pi.events.emit(REGISTER, { namespace: "straw-boss/factory", ownerEligible: false, onReady: (c: NonNullable<typeof channel>) => { channel = c; }, onEvent });
		},
		on(op: Op, handle: (from: string, key: string) => Promise<void>) { handlers.set(op, handle); },
		async ask(to: string, op: Op, key = "") {
			const id = randomUUID(), pending: Pending = { from: to };
			answers.set(id, pending);
			try {
				send({ id, op, to, key });
				const answer = channel && await waitFor(cfg.sleep, () => pending.result, 10_000, 100);
				if (!answer?.accepted) throw new Error(answer?.reason ?? `${to} did not answer ${op} (gone or older sb). Use call_peer or call_tower.`);
			} finally { answers.delete(id); }
		},
	};
}
export type FactoryChannel = ReturnType<typeof factoryChannel>;

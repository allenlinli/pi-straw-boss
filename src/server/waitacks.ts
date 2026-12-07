import type { WaitWireState } from "../link/kinds.ts";
import type { LinkWait, WaitsDeps } from "./linkwaits.ts";

/** A state goes back only for a wait the sender sent with the sixth field. A notice expects no answer. */
export function waitAcks(d: WaitsDeps) {
	return async (ws: string, w: LinkWait, state: WaitWireState, text: string, owner = ""): Promise<void> => {
		if (!w.wait || w.kind === "notice" || !d.caps(w.team, w.device).includes("tower.wait")) return;
		const sent = await d.send(ws, { device: w.device, text, wait: { id: w.wait, state, owner, what: w.what, handle: "" } }).catch((e: Error) => ({ ok: false, error: e.message }));
		if (!sent.ok) d.log("link-wait-ack-failed", { ws, n: w.n, state, error: String(sent.error ?? "").slice(0, 160) });
	};
}

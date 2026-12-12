import { isAbsolute } from "node:path";
import type { Kit } from "../state.ts";
import { lineageHead } from "./lineage.ts";
import { poolEnabled } from "./store.ts";
import { reserveTicket } from "./tickets.ts";

const object = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** pi-team-work checks the same out object before it runs ttt claim. Pi neither waits for a listener nor propagates its errors. */
export function registerTicketClaims({ pi, cfg, guiDir }: Kit, remote: () => boolean = () => false) {
	pi.events.on("teamwork:claiming", message => {
		if (!object(message) || message.v !== 1 || !object(message.out) || message.out.refuse !== undefined) return;
		const { out, sessionId, ticket, cwd } = message;
		try {
			if (remote() || !poolEnabled(guiDir)) return;
			if (typeof sessionId !== "string" || typeof ticket !== "string" || typeof cwd !== "string" || !isAbsolute(cwd) || cwd.includes("\0")) {
				out.refuse = "A ticket claim needs a session, a ticket and an absolute working directory.";
				return;
			}
			const got = reserveTicket(guiDir, { cwd, session: sessionId, ticket, now: cfg.now() }, holder => lineageHead(guiDir, holder));
			if ("refusal" in got) out.refuse = got.refusal;
		} catch { out.refuse = "Could not check the local ticket claim. Try again."; }
	});
}

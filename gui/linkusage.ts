import type { GuiLinkStatus } from "../src/link/guistatus.ts";
import { m } from "./sentences.ts";

/** The primary server's reading, not the connection to this page or the presence of allies. */
export function usage(state?: GuiLinkStatus["state"]) {
	switch (state) {
		case "active": return m.link_running();
		case "not_configured": return m.link_not_configured();
		case "waiting": return m.link_starting();
		case "refused": return m.link_refused();
		case "unavailable": return m.link_unsupported();
		default: return m.link_unknown();
	}
}

export function explanation(state?: GuiLinkStatus["state"]) {
	switch (state) {
		case "waiting": return m.link_holder_wait();
		case "refused": return m.link_policy_reason();
		case "unavailable": return m.link_unsupported_reason();
		default: return m.link_unknown_reason();
	}
}

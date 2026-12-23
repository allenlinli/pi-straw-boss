import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// Load by process role, not by the session's current seat. Pi awaits this factory before dispatching events.
// A chatter may become a main, tower or train even after the package on disk changes: it gets all the code
// for those seats now. There are no late imports on promotion, restore, handover, resume or fork.
export default async function strawBoss(pi: ExtensionAPI): Promise<void> {
	const { HERDR_PANE_ID, PI_SUBAGENT_ID, STRAW_BOSS_RUN_NONCE } = process.env;
	if (PI_SUBAGENT_ID && !STRAW_BOSS_RUN_NONCE) {
		const { registerChild, sessionConfig } = await import("./panesession.ts");
		registerChild(pi, sessionConfig());
	} else if (HERDR_PANE_ID || STRAW_BOSS_RUN_NONCE) {
		const { default: full } = await import("./index.ts");
		full(pi);
	}
}

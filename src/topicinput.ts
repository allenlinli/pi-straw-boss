import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { getKeybindings } from "@earendil-works/pi-tui";

import { wasInjected } from "./topicpending.ts";

export const TOPIC_INPUT = "straw-boss-topic-input";

/** The transcript cannot tell who supplied a user message. Pi tags sendUserMessage inputs and fires input before template expansion, but a preceding input handler can already have rewritten event.text, and a CLI prompt defaults to interactive too. */
export function recordTopicInput(pi: ExtensionAPI, state: string, pane?: string): () => string[] {
	let log: ExtensionContext["sessionManager"] | undefined, off: (() => void) | undefined, draft: string | undefined;
	const clear = () => { off?.(); off = undefined; draft = undefined; log = undefined; };
	pi.on("session_shutdown", clear);
	pi.on("session_start", (_event, ctx) => {
		clear();
		log = ctx.sessionManager;
		if (ctx.mode !== "tui") return;
		off = ctx.ui.onTerminalInput?.((key) => {
			draft = undefined;
			const kb = getKeybindings();
			if (kb.matches(key, "tui.input.submit") || kb.matches(key, "app.message.followUp")) {
				try {
					const text = ctx.ui.getEditorText();
					if (text && !wasInjected(state, [ctx.sessionManager.getSessionFile(), pane && `pane:${pane}`], text)) draft = text;
				} catch { /* unreadable editor: do not attest or interfere with the key */ }
			}
		});
	});
	pi.on("input", (event, ctx) => {
		if (event.source !== "interactive" || ctx.mode !== "tui") return;
		const submitted = draft;
		draft = undefined;
		if (submitted && event.text && submitted.trim() === event.text) pi.appendEntry(TOPIC_INPUT, { session: ctx.sessionManager.getSessionId(), text: submitted });
	});
	return () => {
		if (!log) return [];
		const session = log.getSessionId(); // a fork copies entries but has a different pi session id
		return log.getBranch().flatMap((e) => {
			if (e.type !== "custom" || e.customType !== TOPIC_INPUT) return [];
			const data = e.data as { session?: unknown; text?: unknown } | undefined;
			return data?.session === session && typeof data.text === "string" ? [data.text] : [];
		});
	};
}

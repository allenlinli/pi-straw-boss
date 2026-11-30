import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { getKeybindings } from "@earendil-works/pi-tui";

import { wasInjected } from "./topicpending.ts";

/** The transcript cannot tell who supplied a user message. Pi tags sendUserMessage inputs and fires input before template expansion, but a preceding input handler can already have rewritten event.text, and a CLI prompt defaults to interactive too. */
export function recordTopicInput(pi: ExtensionAPI, state: string, pane?: string): () => string[] {
	const dir = join(state, "typed"), words = new Set<string>();
	let file: string | undefined, off: (() => void) | undefined, draft: string | undefined;
	const clear = () => { off?.(); off = undefined; draft = undefined; file = undefined; words.clear(); };
	pi.on("session_shutdown", clear);
	pi.on("session_start", (_event, ctx) => {
		clear();
		const id = ctx.sessionManager.getSessionId();
		if (!/^[\w-]{1,128}$/.test(id)) return;
		file = join(dir, `${id}.jsonl`);
		try {
			for (const line of readFileSync(file, "utf8").split("\n")) {
				try { const text: unknown = JSON.parse(line); if (typeof text === "string") words.add(text); } catch { /* empty or incomplete row */ }
			}
		} catch { /* no private record, no prior quotes */ }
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
		if (!file || !submitted || !event.text || submitted.trim() !== event.text || words.has(submitted)) return;
		try {
			mkdirSync(dir, { recursive: true, mode: 0o700 });
			appendFileSync(file, `${JSON.stringify(submitted)}\n`, { mode: 0o600 });
			words.add(submitted);
		} catch { /* do not attest a submission that could not be recorded */ }
	});
	return () => [...words];
}

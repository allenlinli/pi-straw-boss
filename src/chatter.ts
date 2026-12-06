import type { Membership } from "./membership.ts";
import type { Kit } from "./state.ts";

// The chatter's first todo (boss 2026-12-06): a chatter, the joined session that is no main, whose todo call creates a todo (create, single or batch; import, a snapshot or a move file into its list; a flow
// expansion) is promoted to its tab's main as boss_promote does, and told so once on that call's result. A tab that already has a main keeps it: the todo stands, and the chatter is told once who the main is.
// One answer settles it: no later todo asks Herdr again (review F001), and calls that land together share the one try (F004). Only a chatter's own turn promotes: a child registers none of this (index.ts),
// and a tower, a train, a tower run, and a teammate's remote turn are no chatter's turn.

/** Whether a call that succeeded wrote todos into this session's list: a todo create or import, or a flow expansion that is no dry run; a ledger refusal comes back with `details.error` and no isError (F002). */
export function createsTodo(name: string, input: unknown, isError: boolean, details?: unknown): boolean {
	const d = details as { error?: unknown; dryRun?: unknown } | undefined;
	if (isError || d?.error) return false;
	return name === "flow" ? d?.dryRun !== true : name === "todo" && ["create", "import"].includes((input as { action?: unknown } | undefined)?.action as string);
}

const article = (word: string) => (/^[aeiou]/.test(word) ? "an" : "a");

export function registerChatterPromotion({ pi, s, me, role, tell }: Kit, d: { promote: Membership["promote"]; runActive(): boolean; remote(): boolean; migrate(): void; kind(): string }) {
	let settled = false, trying = false;
	pi.on("tool_result", async (event) => {
		if (settled || trying || !createsTodo(event.toolName, event.input, event.isError, event.details) || d.runActive() || d.remote() || s.isTower || s.isTrain || role() !== "member") return undefined;
		let line: string | undefined;
		trying = true;
		try {
			const { promoted, text } = await d.promote(false, true); // boss_promote's promotion, on the automatic path a subagent call takes too: a transient Herdr or broker error is the background's
			settled = true; // an answer, either way; a throw below leaves the next todo to try again
			if (promoted) {
				d.migrate(); // a session named `integ <project>` is an integrator from its promotion on, as at a subagent call (session.ts)
				line = `Straw Boss: your first todo made you the main agent of tab ${s.info.tab}, ${article(d.kind())} ${d.kind()}: you now coordinate this tab's work, and your role prompt follows.`;
			} else line = s.mainId && s.mainId !== me() ? `Straw Boss: tab ${s.info.tab} already has a main agent, ${s.info.main}, so this todo did not promote you: you stay a chatter, and the todo is yours. Before you dispatch a subagent or use a shared resource, tell ${s.info.main} with call_peer (to: main).` : `Straw Boss: ${text}`;
		} catch (error) {
			if (!s.warnings?.background(error)) tell(`Straw Boss: ${(error as Error).message}`, "warning");
		} finally {
			trying = false;
		}
		return line ? { content: [...event.content, { type: "text" as const, text: line }] } : undefined;
	});
}

import { clock } from "./autostate.ts";

// What an agent is told under auto mode (docs/specs/2026-11-09-auto-mode.md, §4): written by code, in English, and shaped by the kind of session. The model never writes any of it.

export type AgentKind = "main" | "subagent" | "train" | "run";
const KIND: Record<AgentKind, string> = {
	main: "Decide yourself only where the boss's words in your brief or this session cover it, quoting them; else park it: call_tower why: blocked with the decision in boss and what you need, then go on with work that does not need it, or stop this line and say so in your todos.",
	subagent: "Decide within your brief; else caller_ping your dispatcher with the decision and stop.",
	train: "call_tower blocked with reply: false naming what needs the boss, then end.",
	run: "Record a wait for the boss with tower_memory; it is parked.",
};
/** The tail of a refusal or a cancel: it opens with "Do not ask again or wait." and ends with who ends auto mode. */
export const tailOf = (kind: AgentKind, tool: string): string => ["Do not ask again or wait.", KIND[kind], tool === "secret_drop" ? "Name the secret, never its value." : "", "Only the boss or the head tower ends auto mode."].filter(Boolean).join(" ");
export function refusedText(since: string | undefined, tool: string, kind: AgentKind, input?: unknown): string {
	if (tool === "robot_hand" && input && typeof input === "object" && "command" in input && typeof input.command === "string" && /^\/(?:boss[ \t]+)?reload(?:[ \t]|$)/.test(input.command.trim())) {
		return "sb: auto mode is on. robot_hand is refused. The server reloads idle mains after an sb install. Finish your turn normally, or ask the standing main for a reload pass.";
	}
	return `sb: auto mode is on (since ${clock(since)}; the boss is away): ${tool} waits for the boss and is refused. ${tailOf(kind, tool)}`;
}
export const cancelledText = (since: string | undefined, tool: string, kind: AgentKind) => `sb: auto mode started at ${clock(since)}: this ${tool} was cancelled by sb, not by the boss, who is away. ${tailOf(kind, tool)}`;
/** The transition notice, once per confirmed rev (a steer while a turn runs, `nextTurn` while idle). */
export const onNotice = (since: string | undefined) => `sb: auto mode is on since ${clock(since)}: the boss is away until they end it. Nothing that waits for them runs; decide only where the boss's words cover it, or park it; never wait for the boss.`;
/**
 * The end notice (§8 item 5; boss 2026-12-06, A1, which replaces AR-D3's return): a parked wait stays open for the boss, shown with the others as one list, and its answer comes as any answer does; nobody asks it again. A main and a
 * tower run are also told of `boss_wait_ask` for a card the boss is with them for.
 */
export const offNotice = (at: string | undefined, kind: AgentKind) => `sb: auto mode ended at ${clock(at)}: the boss is back. A wait parked for them stays open for them, shown with the others as one list: do not ask it again; their answer comes to you as ${kind === "run" ? "an event" : kind === "subagent" ? "your dispatcher's word" : "a wait_card message"}.${kind === "main" || kind === "run" ? ` When the boss is with you and the answer cannot wait, call boss_wait_ask (its id, or none for every card ${kind === "run" ? "of your tower's (the head's run: any tower's)" : "you raised"}): sb shows the card and his answer resolves it everywhere.` : ""}`;
export const CALL_TOWER_LINE = "Auto mode: no answer from the boss before it ends. Do not wait on this call: the tower parks it; go on with work that does not need it, or stop this line and say so in your todos.";
export const SHOW_DOC_LINE = "Auto mode: the boss sees this when they are back; do not wait for its form.";
/** A Straw Link gate's denial and the trust question's answer under auto mode (D3, AM-F011): neutral, since a teammate is not told of auto mode (D5). */
export const NO_CONFIRM = "no one can confirm this here now";
/** The once-per-session hint on the boss's first typed input (D2). */
export const typedHint = (since: string | undefined) => `Auto mode is on since ${clock(since)}: agents cannot ask you. /boss auto off ends it.`;

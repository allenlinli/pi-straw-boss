import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { capTasksOf } from "./capacity.ts";
import { isTier, type Tier } from "./priority.ts";

// What `cli.mjs turn run` and `turn join` (server/turncli.ts) learn from the pi process it is called in: that the boss started the turn, which only that process knows (`TurnProof`), and a main's todo in progress. While a
// `bash` or `MonitorCreate` call that names it runs, this process's environment, which both tools hand their command, carries `SB_TURN_BOSS` and `SB_TURN_TODO`. The command text stays as the agent wrote it,
// so pi-todo-ledger reads the same command. `turn run` hands the marks to no program.

export const TURN_BOSS = "SB_TURN_BOSS", TURN_TODO = "SB_TURN_TODO";
/** The turns a program runs in (server/turncli.ts). */
export const TURN_HELD = "SB_TURN_HELD";
/** Their names, `<line>:<entry>` each. A server or a session started inside a turn carries them on after it: whether one still stands is the line's to say (server/turncli.ts). */
export const heldTurns = (env: NodeJS.ProcessEnv) => (env[TURN_HELD] ?? "").split(" ").filter(Boolean);
/** The pi process of the session, for the entries that live as long as it does (`turn join`). A pi started below it sets its own. */
export const SESSION_PID = "SB_SESSION_PID";
const CALLS = /\bturn\s+(?:run|join)\b/;

/** What an entry takes from a todo. */
export interface TodoMark { uid?: string; title: string; tier?: Tier }
/** A main's own todo in progress: the first that names no other owner. */
export function ownTodo(snapshot: unknown): TodoMark | undefined {
	const t = capTasksOf(snapshot).find((x) => x.status === "in_progress" && !x.owner);
	return t && { ...(t.uid ? { uid: t.uid } : {}), title: t.subject.slice(0, 200), ...(t.tier ? { tier: t.tier } : {}) };
}
/** The todo the environment names; none for one that does not read. */
export function todoMark(env: NodeJS.ProcessEnv): TodoMark | undefined {
	try {
		const v = JSON.parse(env[TURN_TODO] ?? "null") as Partial<Record<keyof TodoMark, unknown>> | null;
		return v && typeof v.title === "string" ? { ...(typeof v.uid === "string" && v.uid ? { uid: v.uid } : {}), title: v.title, ...(isTier(v.tier) ? { tier: v.tier } : {}) } : undefined;
	} catch {
		return undefined;
	}
}

export interface MarkDeps { env: NodeJS.ProcessEnv; bossTurn(): boolean; /** The session's own todo in progress. None in a subagent, whose entry names the todo of its launch (`SB_TODO`, `SB_TIER`). */ todo?(ctx: ExtensionContext): TodoMark | undefined }
export function turnMark(pi: Pick<ExtensionAPI, "on">, d: MarkDeps): void {
	const open = new Set<string>(), clear = () => { open.clear(); delete d.env[TURN_BOSS]; delete d.env[TURN_TODO]; };
	clear(); // a pi started from a marked command
	d.env[SESSION_PID] = String(process.pid);
	pi.on("tool_call", (event, ctx) => {
		const command = (event.input as { command?: unknown } | undefined)?.command;
		if ((event.toolName !== "bash" && event.toolName !== "MonitorCreate") || typeof command !== "string" || !CALLS.test(command)) return;
		const todo = (() => { try { return d.todo?.(ctx); } catch { return undefined; } })(), boss = d.bossTurn(); // a replaced session's context throws: no todo
		if (!boss && !todo) return;
		open.add(event.toolCallId);
		if (boss) d.env[TURN_BOSS] = "1";
		if (todo) d.env[TURN_TODO] = JSON.stringify(todo);
	});
	pi.on("tool_execution_end", (event) => { if (open.delete(event.toolCallId) && !open.size) clear(); });
	pi.on("agent_end", clear);
	pi.on("session_shutdown", clear);
}

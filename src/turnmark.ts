import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// How `cli.mjs turn run` (server/turncli.ts) learns that the boss started the turn it is called in: only the pi process knows (`TurnProof`), so while such a `bash` or `MonitorCreate` call runs, this process's
// environment, which both tools hand their command, carries `SB_TURN_BOSS`. The command text stays as the agent wrote it, so pi-todo-ledger reads the same command. `turn run` hands the mark to no program.

export const TURN_BOSS = "SB_TURN_BOSS";
const CALLS = /\bturn\s+run\b/;

export function turnMark(pi: Pick<ExtensionAPI, "on">, d: { env: NodeJS.ProcessEnv; bossTurn(): boolean }): void {
	const open = new Set<string>(), clear = () => (open.clear(), void delete d.env[TURN_BOSS]);
	delete d.env[TURN_BOSS]; // a pi started from a marked command
	pi.on("tool_call", (event) => {
		const command = (event.input as { command?: unknown } | undefined)?.command;
		if ((event.toolName !== "bash" && event.toolName !== "MonitorCreate") || typeof command !== "string" || !CALLS.test(command) || !d.bossTurn()) return;
		open.add(event.toolCallId);
		d.env[TURN_BOSS] = "1";
	});
	pi.on("tool_execution_end", (event) => { if (open.delete(event.toolCallId) && !open.size) clear(); });
	pi.on("agent_end", clear);
	pi.on("session_shutdown", clear);
}

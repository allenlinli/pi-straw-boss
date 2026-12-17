import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { heavyGuard } from "../src/heavyguard.ts";
import { openTable } from "../src/heavyslots.ts";

type Data = Record<string, unknown>;
type Handler = (event: Data, ctx: unknown) => unknown;
export const uid = "t_abcdefghij", own = { uid, own: true, children: [] }, head = "a".repeat(40), checkout = "/work/web";
export const parent = { session: "parent", sessionFile: "/sessions/parent.jsonl", serves: [{ ...own, children: ["/sessions/child.jsonl"] }] };
export const child = { session: "child", sessionFile: "/sessions/child.jsonl", serves: [{ uid, own: false, parentFile: parent.sessionFile }] };

export function rig(base: string, identity = { session: "web", sessionFile: "/sessions/web.jsonl", serves: [own] } as { session: string; sessionFile: string; serves: unknown[] }, now = Date.now) {
	const handlers = new Map<string, Handler[]>(), bus = new Map<string, ((d: unknown) => void)[]>(), logs: Data[] = [];
	const pi = { on: (e: string, h: Handler) => handlers.set(e, [...(handlers.get(e) ?? []), h]), events: { on: (e: string, h: (d: unknown) => void) => bus.set(e, [...(bus.get(e) ?? []), h]) } };
	const ctx = { cwd: checkout, sessionManager: { getSessionId: () => identity.session, getSessionFile: () => identity.sessionFile } };
	const mode = { boss: false, tower: false, train: false, slots: 8 }, env: NodeJS.ProcessEnv = { PI_INTERCOM_SESSION_ID: "not-the-ledger-session" };
	const table = openTable({ dir: join(base, "locks", "heavy"), now, slots: () => ({ total: mode.slots, inForce: mode.slots, level: "green", rowAt: now() }) });
	heavyGuard(pi as never, { env, stateDir: base, table, now, config: () => ({ slots: mode.slots, rules: {} }), bossTurn: () => mode.boss, tower: () => mode.tower, train: () => mode.train,
		node: "/node", cli: "/sb/cli.mjs", threads: () => 0, sleep: () => new Promise(() => {}), log: (event, facts) => logs.push({ event, ...facts }) });
	const emit = (event: string, data: unknown) => { for (const h of bus.get(event) ?? []) h(data); };
	const fire = async (event: string, data: Data, signal?: AbortSignal) => {
		let result: unknown;
		for (const h of handlers.get(event) ?? []) result = (await h({ type: event, ...data }, { ...ctx, signal })) ?? result;
		return result as { block: true; reason: string } | undefined;
	};
	const call = async (toolCallId: string, over: Data | null = {}, toolName = "bash", command = "npm test", signal?: AbortSignal) => {
		const input = { command };
		if (over) emit("todo:attempt", { v: 1, ...identity, toolCallId, tool: toolName, command, checkout, head, core: command, ...over });
		const result = await fire("tool_call", { toolName, toolCallId, input }, signal);
		return { result, command: input.command };
	};
	const end = (toolCallId: string, isError = false, toolName = "bash") => fire("tool_result", { toolName, toolCallId, isError, content: [], structuredContent: { exit_code: isError ? 1 : 0 } });
	const shutdown = () => fire("session_shutdown", {});
	return { call, end, shutdown, emit, fire, mode, env, logs, table };
}

// Two independent pi processes preflight at the same barrier. Neither ends its call before both report.
if (process.argv[1] === fileURLToPath(import.meta.url) && process.send) {
	const g = rig(process.argv[2]);
	process.once("message", async () => {
		const { result } = await g.call(process.argv[3], {}, "MonitorCreate");
		process.send!({ blocked: result?.block === true });
		process.once("disconnect", () => { void g.shutdown(); });
	});
	process.send("ready");
	setTimeout(() => process.exit(3), 60_000).unref();
}

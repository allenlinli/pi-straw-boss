import { makeCtx, trusted } from "./server/client.ts";
import { slotOf } from "./server/record.ts";
import { callControl, type Reply } from "./server/socket.ts";

export type ServerCall = (request: Record<string, unknown>, timeoutMs?: number) => Promise<Reply | undefined>;

/** One request to the live sb server of this account over its control socket; undefined when none runs, it is not trusted, or it does not answer. A server is never started for it. */
export function callServer(env: NodeJS.ProcessEnv, stateDir: string): ServerCall {
	return async (request, timeoutMs = 10_000) => {
		try {
			const ctx = makeCtx({ env, slot: slotOf(stateDir, env), version: "0.0.0", cli: "cli.mjs", by: "train_car", spawn: () => { throw new Error("train_car never starts a server"); } });
			const record = await trusted(ctx);
			if (!record || !ctx.alive(record.pid)) return undefined;
			return (await callControl(record.socket, record.secret, { ...request, cmd: String(request.cmd) }, timeoutMs)).reply;
		} catch {
			return undefined;
		}
	};
}

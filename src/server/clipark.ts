import { allText, PARK_ALL_MS } from "../bosspark.ts";
import { type Ctx, heldError, ServerError } from "./client.ts";
import { patience } from "./hellopatience.ts";
import type { MainPark, ParkOp } from "./parkall.ts";

/** Ask only the running server; patience allows a slow hello, but never repeats a request already sent. */
export async function runParkAll(ctx: Ctx, op: ParkOp, json: boolean, { out, err }: { out(text: string): void; err(text: string): void }): Promise<number> {
	const fail = (error: string) => { err(`${json ? JSON.stringify({ error }) : error}\n`); return 1; };
	const patient = patience(ctx, { cmd: "park-all", op }, { timeoutMs: PARK_ALL_MS });
	let seen;
	try { seen = await patient.probe(); } catch (error) {
		if (error instanceof ServerError) return fail(error.message);
		throw error;
	}
	if (!seen.live || !seen.record) return fail(heldError(ctx, seen)?.message ?? "The sb server is not running.");
	const answer = await patient.send(seen.record);
	if (!answer.ok || !Array.isArray(answer.mains)) return fail(`The sb server did not ${op} the mains: ${answer.error ?? "no per-main results"}`);
	const mains = answer.mains as MainPark[];
	out(`${json ? JSON.stringify({ mains }) : allText(op, mains)}\n`);
	return mains.some((m) => !m.result && !m.skipped) ? 1 : 0;
}

import { type Ctx, lockFor, passGate, ServerError, trusted } from "./client.ts";
import { type Operation, queueHold } from "./queuehold.ts";
import { EVENT_ID, SNAPSHOT } from "./queuejournal.ts";

const usage = "queue --workspace ID (--dry-run | --quarantine SNAPSHOT | --restore SNAPSHOT) [--ids ID,ID]";
function operation(flags: Record<string, string | true>): Operation | undefined {
	const { quarantine, restore } = flags, preview = flags["dry-run"];
	if ([preview, quarantine, restore].filter(v => v !== undefined).length !== 1) return;
	const ids = typeof flags.ids === "string" ? flags.ids.split(",") : undefined;
	if (ids && !ids.every(id => EVENT_ID.test(id))) return;
	if (preview) return { kind: "preview", ids };
	if (typeof quarantine === "string" && SNAPSHOT.test(quarantine)) return { kind: "quarantine", snapshot: quarantine, ids };
	if (!ids && typeof restore === "string" && SNAPSHOT.test(restore)) return { kind: "restore", snapshot: restore };
	return;
}

export async function runQueue(ctx: Ctx, flags: Record<string, string | true>, json: (v: unknown) => void, err: (s: string) => void) {
	const { workspace } = flags, op = operation(flags);
	if (!op || typeof workspace !== "string" || !/^[A-Za-z0-9_-]+$/.test(workspace)) return (err(`usage: ${usage}\n`), 2);
	await passGate(ctx);
	// Do not start, signal or connect to a server. The explicit stop mark excludes an unrecorded
	// handoff in progress. Hold server.lock across the second check and every disk operation.
	const lock = op.kind === "preview" ? undefined : await lockFor(ctx, 0);
	try {
		if (lock) {
			const record = await trusted(ctx);
			if (record?.stopped !== true || record.restarting || record.herdr !== ctx.slot.herdr || !Number.isSafeInteger(record.pid) || record.pid < 1 || ctx.alive(record.pid)) {
				throw new Error("The sb server must be stopped explicitly and its process gone");
			}
		}
		json(queueHold(ctx.slot, workspace, op, ctx.now()));
		return 0;
	} catch (cause) {
		if (cause instanceof ServerError) throw cause;
		err(`queue: ${(cause as Error).message}\n`);
		return 1;
	} finally { lock?.release(); }
}

import { isPromise } from "node:util/types";
import type { Kit } from "../state.ts";
import { importCall } from "./rule.ts";

type ClaimDetails = { item: string; path: string } & ({ claim: number } | { ticket: string });
interface ImportRequest { v: 1; sessionId: string; path: string; append: true; out?: unknown }
const reason = (error: unknown) => (error instanceof Error ? error.message : typeof error === "string" ? error : "").trim() || "todo:import failed without a reason";

/** After admission and outside the record lock: the ledger runs sb-pool and emits todo:changed before answering.
 * A pool claim and a ticket seed both move one task. Only the ledger knows its local number or has a receipt. */
export async function importClaim(events: Pick<Kit["pi"]["events"], "emit">, sessionId: string, subject: string, details: ClaimDetails) {
	const { item, path } = details, label = `Claimed ${item} «${subject}»`;
	const reference = "claim" in details ? `claim ${details.claim}` : details.ticket;
	const held = `${label} (${reference}).`;
	const failed = (error: string) => ({
		isError: true, details: { ...details, error },
		text: `${held} Import not confirmed: ${error}\nThe ledger may already have written the todo. Do not claim again. Resolve the error, then retry on the original session branch: ${importCall(path)}.`,
	});
	const req: ImportRequest = { v: 1, sessionId, path, append: true };
	const invalid = "invalid todo:import reply";
	try {
		events?.emit?.("todo:import", req);
	} catch (error) {
		// A later listener can throw after the ledger has already started the import.
		if (isPromise(req.out)) await req.out.catch(() => {});
		return failed(reason(error));
	}
	if (req.out === undefined) return { text: `${held} No ledger answered todo:import. Now call ${importCall(path)}.`, details };
	if (!isPromise(req.out)) return failed(invalid);
	try {
		const reply: unknown = await req.out;
		if (!reply || typeof reply !== "object" || Array.isArray(reply) || !("ok" in reply)) return failed(invalid);
		if (reply.ok === false && "refusal" in reply && typeof reply.refusal === "string" && reply.refusal.trim()) return failed(reply.refusal);
		if (reply.ok !== true || "refusal" in reply || "error" in reply || !("ids" in reply) || !Array.isArray(reply.ids)) return failed(invalid);
		const { ids } = reply;
		if (!ids.length) return { text: `${held} The ledger verified the receipt. No new todo was added.`, details };
		const todo: unknown = ids[0];
		if (ids.length !== 1 || typeof todo !== "number" || !Number.isSafeInteger(todo) || todo < 1) return failed(invalid);
		return { text: `${label} as todo #${todo}.`, details: { ...details, todo } };
	} catch (error) {
		return failed(reason(error));
	}
}

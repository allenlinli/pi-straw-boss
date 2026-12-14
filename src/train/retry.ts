import type { LedgerRow, Opened, OpenerEnv } from "../opener.ts";
import { OpenLimitError } from "../openlimits.ts";
import { trainToken, type TrainId } from "../trainrole.ts";
import { launchApp } from "./launch.ts";
import { readDeparture } from "./departure.ts";
import { openingFacts } from "./opening.ts";
import { requestKey, unusedBoard, type AbortProof } from "./preflight.ts";
import type { TrainOpening } from "./takeback.ts";

/** Only the local direct route supplies this capability. The tower tool cannot construct it. */
export interface Retry {
	session: string;
	retire(old: Opened, proof: AbortProof): Promise<void>;
}

/** The same request on its original opening, not a take-back alias. Read again after the close, before creating the replacement. */
export function original(env: OpenerEnv, train: TrainId, sender: string, request: string, retry: Retry) {
	const key = requestKey(sender, request), token = trainToken(train);
	const rows = env.ledger?.entries().filter(row => row.opened?.train && trainToken(row.opened.train) === token) ?? [];
	const row = rows[0], old = row?.opened, kept = old?.kept, facts = openingFacts(request);
	if (rows.length !== 1 || row?.key !== key || row.outcome !== "opened" || row.sender !== sender || old?.sender !== sender || old.main !== retry.session || old.repeated || !old.pane || !old.tab || !kept || !Array.isArray(kept.heads) || JSON.stringify(kept.heads) !== JSON.stringify(facts.heads) || kept.base !== facts.base || kept.joined?.length) {
		throw new OpenLimitError("Retry needs the exact original manifest and session id, with no other open or later joins");
	}
	if (!env.stateDir || !unusedBoard(env.stateDir, train)) throw new OpenLimitError("Cannot retire a train with board or step evidence");
	const departure = readDeparture(env.stateDir, train.project, train.code);
	if (!departure || "refusal" in departure || departure.project !== train.project || departure.code !== train.code || departure.app !== launchApp(request)) throw new OpenLimitError("Cannot verify the original departure settings");
	return { row, old, kept, proof: { train: token, key, sender, pane: old.pane } };
}

export async function replaceTrain(env: OpenerEnv, train: TrainId, sender: string, request: string, retry: Retry): Promise<TrainOpening> {
	const before = original(env, train, sender, request, retry);
	await retry.retire(before.old, before.proof);
	const after = original(env, train, sender, request, retry);
	if (JSON.stringify(before.row) !== JSON.stringify(after.row)) throw new OpenLimitError("The original open changed during retirement");
	return after.kept;
}

/** Replace only the active pointer. Preserve prior sessions as history, not as live entries for take-back, train joins, or milestone close. */
export function recordRetry(env: OpenerEnv, key: string, opened: Opened, session: string) {
	const prior = env.ledger!.entries().find(r => r.key === key);
	if (prior?.opened?.main !== session) throw new Error("The train ledger changed during replacement");
	const next: LedgerRow = { ...prior, opened, at: Date.now(), retired: [...(prior.retired ?? []), { session, pane: prior.opened.pane, tab: prior.opened.tab, at: prior.at }] };
	env.ledger!.put(next);
	if (env.ledger!.entries().find(r => r.key === key)?.opened?.main !== opened.main) throw new Error("Could not persist the replacement train's session");
}

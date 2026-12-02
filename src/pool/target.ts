import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { heldHere } from "../hold.ts";
import { readEffectiveConfig, readPolicy } from "../link/policy.ts";
import { replayEncoded } from "../link/roster.ts";
import { LinkStore } from "../link/store.ts";
import { updateItem } from "./store.ts";
import { type Item, type From, withHistory } from "./rule.ts";

export function targetRefusal(m: { from: string; fromLabel: string; fromAttended: boolean | undefined; level: string }, heldBy: string | undefined): string | undefined {
	if (m.fromAttended === undefined) return "the sender is not in this team's current roster";
	if (!m.fromAttended) return "a box posts no work to another device: pool items come from an attended controller";
	if (m.level !== "dispatch") return `this computer trusts ${m.fromLabel} at ${m.level}; a pool item needs dispatch`;
	if (heldBy && heldBy !== m.from) return "this computer is held by another controller: its capacity is that device's";
	return undefined;
}

/** Session, CLI and server claims read the same signed roster and effective policy. Replay needs no private key to verify membership or attendance. */
export function receivedRefusal(dir: string, f: From, now: number, policyPath?: string): string | undefined {
	const link = join(dir, "link"), home = homedir(), dirs = { home, agentDir: process.env.PI_CODING_AGENT_DIR ?? join(home, ".pi", "agent") };
	let attended: boolean | undefined;
	try {
		const self = readFileSync(join(link, "device.id"), "utf8").trim(), tf = new LinkStore(link).readTeam(f.team);
		const roster = replayEncoded(Buffer.from(f.team, "hex"), tf.entries.map(e => Buffer.from(e, "base64url")));
		if (roster.ok && roster.value.members.has(self)) attended = roster.value.members.get(f.device)?.attended;
	} catch { /* No verified roster, no work. */ }
	return targetRefusal({ from: f.device, fromLabel: f.label, fromAttended: attended, level: readEffectiveConfig(readPolicy({ ...dirs, ...(policyPath ? { path: policyPath } : {}) }), dir, dirs).trust.get(f.device) ?? "none" }, heldHere(dir, now)?.device);
}

export type ReceivedCheck = typeof receivedRefusal;
const rejected = (it: Item, now: number, why: string): Item => ({ ...it, state: "dropped", history: withHistory(it, { at: now, what: "refused", why }) });

/** Before the watch offers a received item, reject the same push under its lock if authorization has changed. The box reports the dropped copy on its minute. */
export function mayOfferReceived(dir: string, key: string, it: Item, now: number, check: ReceivedCheck = receivedRefusal): boolean {
	if (!it.from) return true;
	const why = check(dir, it.from, now);
	if (!why) return true;
	updateItem(dir, key, it.id, undefined, x => x.state === "open" && x.from?.pushId === it.from!.pushId ? rejected(x, now, why) : undefined);
	return false;
}

export function refuseClaim(dir: string, it: Item, now: number, check: ReceivedCheck = receivedRefusal, write: (next: Item) => void): string | undefined {
	const why = it.from && check(dir, it.from, now);
	if (why) write(rejected(it, now, why));
	return why;
}

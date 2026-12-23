import { createHash } from "node:crypto";
import { netMembers, type Reach } from "../reach.ts";
import { readRecords } from "../roles.ts";
import { idOfFile } from "../stragglerscan.ts";
import { readTopic, topicCovers, topicsDir } from "../topic.ts";
import { type Dispatched, MAX_ROUND, mayOffer, TAKES, withOffer } from "./dispatch.ts";
import { holdsFor, lineageOf } from "./lineage.ts";
import { type Item, withHistory } from "./rule.ts";
import { returnItem } from "./giveback.ts";
import { dispatchWaiting } from "./waitstore.ts";

/** A holder's offer or open spends a round. Check the holder inside the return lock too:
 * handover can change it without changing the claim number. Never release on a refusal. */
export function passDispatch(state: string, key: string, it: Item, by: string, now: number, to?: string, copy?: Record<string, unknown>): Dispatched {
	const refused = `Dispatched item ${it.id} is not yours to pass on`;
	if (!it.dispatch || !it.claim || !holdsFor(state, it.claim.by, by)) throw new Error(refused);
	const next = returnItem(state, key, it.id, { n: it.claim.n, now, copy, returner: by, why: to ? "offered on" : "opening a main", place: (x, holder) => {
		if (!holdsFor(state, holder, by)) throw new Error(refused);
		if (x.dispatch.held) throw new Error(`No new round after round ${MAX_ROUND}: keep the item or return it for the boss`);
		if (dispatchWaiting(x, now)) throw new Error(`pool item ${x.id} is still waiting`);
		if (!to) return x; // The opener claims next; a crash here leaves a return for the tower.
		const { tower, event } = x.dispatch, memo = {};
		const no = mayOffer(x, to, tower, id => lineageOf(state, id, memo), now);
		if (no) throw new Error(no);
		const dlv = createHash("sha256").update(`${event}\ndispatch\n${to}`).digest("hex").slice(0, 16);
		const offered = withOffer(x, { to, at: now, by: "run", dlv, tower });
		const offers = offered.dispatch.offers.map(o => o.dlv === dlv && o.round === x.dispatch.round ? { ...o, queued: true as const, from: by } : o);
		return { ...offered, history: withHistory(x, { at: now, what: "offered", by: to }), dispatch: { ...offered.dispatch, returned: undefined, offers } };
	} });
	if (!next?.dispatch) throw new Error(refused);
	return next as Dispatched;
}

/** Same receivers as a tower forward. A peer's opened-by mark can outlive the pane token. */
export function checkReceiver(state: string, net: Awaited<ReturnType<Reach["read"]>>, it: Item, to: string) {
	const target = netMembers(net.sessions, net.ps).find(m => m.s.id === to);
	const pane = net.ps.find(p => p.pane_id === target?.s.herdrLocation?.paneId);
	if (!target || !pane || target.role !== "main" || !TAKES.has(target.duty) || pane.tokens?.sb_closing || !holdsFor(state, to, to)) throw new Error("Only a live coordinator or standing main takes dispatched work");
	if (pane.tokens?.sb_opened_by?.startsWith("link:") || readRecords(state).some(({ record }) => record.openedBy?.startsWith("link:") && idOfFile(record.file) === to)) throw new Error("No dispatch to a main opened for a teammate's device");
	const topic = readTopic(topicsDir(state), to), at = it.task.metadata?.cwd;
	if (topic && !topicCovers(topic, typeof at === "string" ? at : it.project)) throw new Error("The receiver's topic does not cover this item");
}

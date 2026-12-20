import { join } from "node:path";
import { safeSession } from "../board.ts";
import { capDir, capTasksOf, nameKey } from "../capacity.ts";
import { hostRows } from "../host/launch-proof.ts";
import { controlsHost, type HostManager } from "../host/rotation.ts";
import { isStarting, liveGrant, queueDir, readTickets } from "../capqueue.ts";
import { ledgerOfBranch } from "../todo/replay.ts";
import { launchGraph, ownLedger } from "./launch.ts";
import { raise } from "./tiers.ts";

const guide = [
	'Priority (read only). Set with todo {action:"update",id:7,metadata:{priority:"high"}} or the same metadata on create. Values: low, normal (default), high, urgent.',
	'Raising to urgent needs a boss-started turn or metadata.ticket matching the latest successful Urgent tracker read on this branch (team_work start/pickup or ttt show). Labels, bash and relayed requests are not proof. Check for refusal.',
	'Bind subagent item to the open todo UID or <session8>#<id>. A dependent lends its effective tier to its blockedBy prerequisites transitively, never the reverse. Link new prerequisites before dispatch; independent tasks need their own priority.',
	'own = saved; effective includes inheritance; launch includes the boss-turn high floor. queued = ticket tier including its floor and published promotions, used at the next look without resetting queuedAt. Only effective urgent bypasses attended red; high waits. Unattended budgets still apply.',
	'An edit starts nothing. Never probe with subagent or cancel/requeue. Check blockers, ticket state and running (active names on this host, even after a ticket disappears). If running is null, host status is unknown: verify before dispatch. Never repeat a starting or running launch.',
	'For a verified waiting ticket now effective urgent, or a grant, call subagent once with the same name and item when ready. If unverified, check the item and ledger first. Filter: board_read {only:"priority",name:"#7"} or use a UID.',
].join("\n");

interface Context {
	session: string; dir: string; localMain: boolean; bossTurn: boolean; now: number;
	manager?: HostManager & { getBranch(): readonly unknown[] };
}
/** This view never calls admission, marks a ticket or reads another main's branch. */
export function priorityView(c: Context, params: { name?: string; scope?: string; device?: string }) {
	const { session, manager, now } = c;
	if (!c.localMain || !safeSession(session) || manager?.getSessionId() !== session || params.device !== undefined || (params.scope && params.scope !== "local")) throw new Error("Priority is private to the current local main. Omit device and scope.");
	const rows = controlsHost(manager) ? hostRows() : undefined;
	const running = rows instanceof Map ? [...rows.values()].flatMap(row => typeof row?.name === "string" && !row.persistent ? [row.name] : []) : null;
	const active = new Set(running?.map(nameKey));
	const snapshot = ownLedger(ledgerOfBranch(manager.getBranch()), session);
	const graph = launchGraph(capTasksOf(snapshot));
	const match = (id?: number, uid?: string) => !params.name || params.name === uid || params.name === `#${id}`;
	const tickets = readTickets(queueDir(capDir(join(c.dir, "board"))), now).filter(t => t.session === session && match(t.todo, t.uid)).map(t => {
		const verified = !!t.uid && !!t.todo && graph.byId.get(t.todo)?.uid === t.uid && raise(t.tier, graph.tierOf(t.todo)) === t.tier;
		return { id: t.id, name: t.name, todo: t.todo, item: t.uid, queued: t.tier, queuedAt: t.queuedAt, verified, state: active.has(t.key) ? "running" : isStarting(t, now) ? "starting" : liveGrant(t, now) ? "granted" : "waiting" };
	});
	const queued = new Set(tickets.map(t => t.todo));
	const selected = graph.open.filter(t => match(t.id, t.uid));
	const todos = selected.filter((t, i) => queued.has(t.id) || i < 20).map(t => {
		const effective = graph.tierOf(t.id);
		return { id: t.id, item: t.uid, own: t.tier ?? "normal", effective, launch: raise(effective, c.bossTurn ? "high" : undefined), blockers: graph.blockers(t.id) };
	});
	const details = { ledger: snapshot ? "current" : "unavailable", bossTurn: c.bossTurn, running, todos, omitted: selected.length - todos.length, tickets };
	return { text: `${guide}\n${JSON.stringify(details)}`, details };
}

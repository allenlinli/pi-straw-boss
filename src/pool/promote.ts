import { randomUUID } from "node:crypto";
import { isPromise } from "node:util/types";
import type { WorkRecord } from "@weihung1017/work-store";
import { ticketField } from "../boardticket.ts";
import { readSent } from "../capacity.ts";
import { ledgerList } from "../forkimport.ts";
import type { Kit } from "../state.ts";
import { slipsInText } from "../train/cars.ts";
import { holdsFor, lineageHead } from "./lineage.ts";
import { excluded, promotionDue, promotionKey, promotionRecipient } from "./promotion-facts.ts";
import { claimPriority } from "./rank.ts";
import type { Item } from "./rule.ts";
import { itemOf, readSide } from "./side.ts";
import { findItem, homeOf, isItemId, poolDir, poolEnabled, poolKey, poolsDir, readItem, storeOf } from "./store.ts";
import { poolMark } from "./waits.ts";

const localFacts = (r: WorkRecord) => ((r.ext ??= {}).sb ??= {});
const view = (dir: string, key: string, project: string, r: WorkRecord) => itemOf(r, readSide(poolDir(dir, key), r.uid), project, homeOf(dir));

/** /boss requests a notice, never a tracker write in the command handler. */
export function requestPromotion(dir: string, id: string): string {
	if (!poolEnabled(dir)) return "The work pool is off.";
	const found = findItem(dir, id);
	if (!found) return `No pool item ${id}.`;
	const { key, item: { project } } = found, store = storeOf(project);
	if (!store.info()?.binding) return `No tracker binding for ${project}. ${id} stays in the pool.`;
	const saved = store.transact(id, "pool", r => {
		const it = view(dir, key, project, r);
		if (!it) return;
		const refusal = excluded(it);
		if (refusal) throw new Error(refusal);
		localFacts(r).promoteRequested = true;
		return r;
	});
	return saved ? `Promotion requested for ${id}. The pool sends one notice to the holder, poster or project tower.` : `No pool item ${id}.`;
}

/** A successful outgoing slip (same parser as carrows.ts). Only an explicit item id links it to pool work, not a subject or a wait. */
export function recordPoolSlips(dir: string, cwd: string, session: string, message: string) {
	for (const slip of slipsInText(message)) {
		if (slip.over || slip.problems?.length || (slip.coordinator ?? session) !== session) continue;
		for (const id of slip.tickets.filter(isItemId)) {
			const { project, key } = poolKey(cwd);
			storeOf(project).transact(id, "pool", r => {
				const it = view(dir, key, project, r);
				if (!it || excluded(it) || r.local.cars?.includes(slip.head)) return;
				const owner = it.claim?.by ?? (it.posted.by.startsWith("session:") ? it.posted.by.slice(8) : undefined);
				if (!owner || !holdsFor(dir, owner, session)) return;
				(r.local.cars ??= []).push(slip.head);
				return r;
			});
		}
	}
}

interface CreateRequest { v: 1; cwd: string; item: string; priority: number; out?: unknown }
type Reply = { ticket: string } | { refusal: string; beforeCreate: boolean };
const object = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** pi-team-work 0.7 reserves out during emit. A refusal can also mean ttt lost the result of a write. */
async function create(events: Kit["pi"]["events"], req: CreateRequest): Promise<Reply | undefined> {
	try { events.emit("teamwork:create", req); }
	catch {
		if (isPromise(req.out)) await req.out.catch(() => {});
		return;
	}
	if (req.out === undefined) return { beforeCreate: true, refusal: "No pi-team-work listener. Promotion needs pi-team-work 0.7 and ttt 4.2 or later." };
	if (!isPromise(req.out)) return;
	const reply: unknown = await req.out.catch(() => undefined);
	if (!object(reply) || Object.keys(reply).length !== 1) return;
	if (typeof reply.ticket === "string" && ticketField(reply.ticket).ticket === reply.ticket) return { ticket: reply.ticket };
	if (typeof reply.refusal !== "string" || !reply.refusal.trim()) return;
	const beforeCreate = /^(?:ttt [\w.+-]+ does not support the shared pool\.|No ttt workspace at |ttt was not found\.|ttt config show \(exit |ttt [\w.+-]+ is too old for team_work)/.test(reply.refusal);
	return { refusal: reply.refusal, beforeCreate };
}

function todoHint(kit: Kit, key: string, it: Item, ticket: string) {
	const claim = it.claim;
	if (!claim || it.state !== "claimed" || !holdsFor(kit.guiDir, claim.by, kit.me())) return "";
	const todo = ledgerList(kit.s.branch())?.tasks.find(t => {
		const mark = poolMark(t);
		return mark?.item === it.id && mark.key === key && mark.claim === claim.n && (t.status === "pending" || t.status === "in_progress");
	});
	const action = { action: "update", id: todo?.id ?? "<your todo number>", metadata: { ticket } };
	return ` ${todo ? "Update your copy" : "After importing the claim, use its todo number"}: todo ${JSON.stringify(action)}.`;
}

interface Caller {
	key: string; project: string; cwd: string; id: string;
	role(): "main" | "tower" | undefined;
	remote(): boolean;
	towerMay(key: string, project: string): Promise<void>;
	bossTurn(): boolean;
}

/** D8. Save one attempt on the shared record, not a session or process lock. A crash after this point cannot license another issue. */
export async function promote(kit: Kit, caller: Caller) {
	const { guiDir: dir, cfg, pi, s, me } = kit, { key, project, cwd, id } = caller, session = me(), role = caller.role();
	const invalid = () => new Error(`No promotable pool item ${id} in ${project}`);
	if (!isItemId(id) || !session || !role || !readItem(dir, key, id)) throw invalid();
	if (role === "tower") await caller.towerMay(key, project);
	const live = new Set((await s.c.listSessions()).map(x => x.id));
	if (caller.role() !== role || caller.remote() || me() !== session || s.closing || s.rotating || s.saved.successor || !poolEnabled(dir) || poolKey(cwd).project !== project) throw invalid();
	const store = storeOf(project), attempt = randomUUID(), boss = caller.bossTurn();
	const noticed = readSent(poolsDir(dir))[promotionKey(key, id, true)] !== undefined;
	let priority: number | undefined;
	const reserved = store.transact(id, "pool", r => {
		const it = view(dir, key, project, r);
		if (!it || r.uid !== id || r.local.reach !== undefined) throw invalid();
		const recipient = promotionRecipient(it, true, x => lineageHead(dir, x), live);
		if (recipient ? recipient !== session : role !== "tower") throw new Error("Only the live holder, else the poster, else the project's tower promotes this item.");
		const refusal = excluded(it);
		if (refusal) throw new Error(`Not promoted: ${refusal}.${it.source ? todoHint(kit, key, it, it.source.id) : ""}`);
		if (!store.info()?.binding) throw new Error(`No tracker binding for ${project}. ${id} stays in the pool.`);
		if (!boss && (!noticed || !promotionDue(it, cfg.now(), true))) throw new Error("Promote only on the pool's notice or the boss's request.");
		priority = claimPriority(it);
		localFacts(r).promoting = attempt;
		return r;
	});
	if (!reserved || !priority) throw invalid();
	// ttt needs this very record's lock to bind it as sync. No pool lock spans emit or the response.
	const result = await create(pi.events, { v: 1, cwd, item: id, priority });
	const remote = store.get(id)?.remote, binding = store.info()?.binding;
	const verified = result && "ticket" in result && remote?.id === result.ticket && binding?.source === remote.source && binding.targets.includes(remote.target);
	if (verified || (result && "refusal" in result && result.beforeCreate && !remote)) {
		store.transact(id, "pool", r => {
			if (r.ext?.sb?.promoting !== attempt) return;
			delete r.ext.sb.promoting;
			return r;
		});
		if ("refusal" in result) throw new Error(result.refusal);
		const ticket = result.ticket, item = readItem(dir, key, id);
		return { text: `Bound ${id} to ${ticket}.${item ? todoHint(kit, key, item, ticket) : ""}`, details: { item: id, ticket } };
	}
	const reason = result && "refusal" in result ? `${result.refusal} ` : "";
	throw new Error(`${reason}Promotion of ${id} is unconfirmed. Check the tracker; do not create another ticket.`);
}

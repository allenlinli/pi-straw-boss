import { allyLabel } from "../boardauto.ts";
import { DEVICE_FRESH_MS, type MainFacts } from "../capacity.ts";
import { type OwnerPoint, type PeerOwner, type PeerRelation, singleTicket } from "../link/ownerwire.ts";
import { insideAsync } from "../link/routing.ts";
import { type Live, type Owner, ownerQuery, TICKET_FORM } from "../owner.ts";
import { lookupOwners, type OwnerDeps } from "../ownersources.ts";
import type { CarBook } from "./carbook.ts";
import type { Reply, Request } from "./socket.ts";

// Who owns one ticket (docs/specs/2026-12-09-owner-lookup.md). Only an explicit local request starts a link query.
export interface OwnerOps {
	stateDir: string; now(): number;
	book?(): Pick<CarBook, "ownerRead"> | undefined;
	/** The capacity watch's latest live mains, and the panes eligible for the ally board (never on the wire). */
	look?(): { at: number; facts: readonly Pick<MainFacts, "session" | "name" | "workspace" | "workspaceLabel" | "tab" | "state" | "workers">[]; scope?: ReadonlyMap<string, { cwd: string; name: string }> } | undefined;
	point?(ticket: string, fresh: boolean): OwnerPoint | undefined;
	sleep?: OwnerDeps["sleep"]; sources?: OwnerDeps["sources"];
}
type Look = ReturnType<NonNullable<OwnerOps["look"]>>;
/** The live mains of a look under 5 minutes old (the device row's freshness); none otherwise. */
export function liveOf(look: Look, now: number): Map<string, Live> | undefined {
	if (!look || now - look.at > DEVICE_FRESH_MS) return undefined;
	return new Map(look.facts.map((m) => [m.session, { name: m.name, state: m.state, workspace: m.workspaceLabel ?? m.workspace, ...(m.tab ? { tab: m.tab } : {}), workers: [...m.workers] }]));
}
function local(o: OwnerOps, q: { ticket: string; key: string }, look: Look, project?: string) {
	const now = o.now(), live = liveOf(look, now), cars = o.book?.()?.ownerRead();
	return lookupOwners(q, { stateDir: o.stateDir, now, ...(cars ? { cars } : { carsWhy: "the sb server is still starting" }), ...(live ? { live } : { netWhy: "the sb server has no look of the net from the last 5 minutes" }),
		...(project ? { includePool: (dir: string) => insideAsync(dir, project) } : {}), ...(o.sleep ? { sleep: o.sleep } : {}), ...(o.sources ? { sources: o.sources } : {}) });
}
function relationOf(h: Owner): PeerRelation | undefined {
	if (h.match !== "ticket" || h.device || h.state === "unconfirmed (restart)") return;
	if (h.kind === "main") return h.relation === "doing" ? "doing" : h.relation === "next" ? "waiting" : undefined;
	if (h.kind === "pool" && h.relation === "claimed") return "waiting";
	if ((h.kind === "car" || h.kind === "train" || h.kind === "integrator") && ["riding", "forwarded", "waiting"].includes(h.relation)) return "car";
	return;
}
/** The remote sink has no path back to the point caller. Never use a subject as an oracle, nor a clipped local name (a cut can defeat scrubbing). */
export async function answerForPeer(o: OwnerOps, ticket: string, project: string): Promise<PeerOwner | undefined> {
	const q = ownerQuery(ticket), look = o.look?.();
	if ("refusal" in q || !singleTicket(ticket) || !look?.scope || !liveOf(look, o.now())) return;
	const answer = await local(o, q, look, project);
	for (const hit of answer.owners) {
		const relation = relationOf(hit), pane = hit.session && look.scope.get(hit.session);
		if (!relation || !pane || !await insideAsync(pane.cwd, project)) continue;
		const current = o.look?.(), session = hit.session!;
		if (!liveOf(current, o.now())?.has(session) || current?.scope?.get(session)?.cwd !== pane.cwd) return;
		return { hit: true, name: pane.name === session ? "?" : allyLabel(pane.name, 40) || "?", relation };
	}
	return answer.partial || answer.net || answer.cars ? undefined : { hit: false };
}
/** The ordinary owner answer never waits for the network. A proactive claim asks `owner-point` for just the fresh peer reports. */
export function ownerReply(o: OwnerOps, request: Request): Promise<Reply> | undefined {
	if (request.cmd !== "owner" && request.cmd !== "owner-point") return undefined;
	const q = ownerQuery(request.ticket), fresh = request.cmd === "owner-point";
	if ("refusal" in q || (fresh && !singleTicket(request.ticket))) return Promise.resolve({ ok: false, error: `Not a ticket id: ${TICKET_FORM}.` });
	let point: OwnerPoint | undefined;
	try { point = o.point?.(q.ticket, fresh); } catch { /* a failed link cannot prevent the local read */ }
	if (fresh) return point ? point.done.then(r => ({ ok: true, ...r })) : Promise.resolve({ ok: true });
	return local(o, q, o.look?.()).then(a => ({ ok: true, ...a, ...point?.read() }), (error: Error) => ({ ok: false, error: error.message }));
}
/** The answer for a tower run's `board_read {ticket}` (runtools.ts): the op's, a refusal thrown. */
export const ownerAnswer = async (o: OwnerOps, ticket: unknown): Promise<Record<string, unknown>> => (({ ok, error, ...a }) => { if (!ok) throw new Error(String(error)); return a; })(await ownerReply(o, { cmd: "owner", ticket })!);

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { storeKey } from "@weihung1017/work-store";
import { clean } from "../boardtext.ts";
import { type Hit, type Relation, sameTicket, tokenIn } from "../owner.ts";
import type { Item } from "./rule.ts";
import { poolDir, readItems, readPools } from "./store.ts";
import { ticketOwner } from "./tickets.ts";

export interface PoolScope {
	/** A peer may only learn about pools inside its team's project. */
	includePool?(project: string): Promise<boolean>;
	/** Local routing evidence from the same read, never a field of an owner or its JSON. */
	ticketProject?(project: string): void;
}
function checkedProject(key: string, project: unknown): string | undefined {
	return typeof project === "string" && storeKey(project).slice(0, 16) === key ? project : undefined;
}
/** A pool key alone is not a ticket binding. Check the pending reservation in that pool, not a caller-supplied path. */
export async function reservedProject(dir: string, pool: unknown, ticket: string): Promise<string | undefined> {
	if (typeof pool !== "string") return;
	try {
		const file = join(poolDir(dir, pool), "project.json");
		const [marker, claim] = await Promise.all([readFile(file, "utf8"), ticketOwner(dir, pool, ticket)]);
		if (claim?.poolStart && !claim.poolStart.entered && !claim.uid) return checkedProject(pool, JSON.parse(marker)?.project);
	} catch { /* unavailable or invalid marker */ }
	return;
}

const POOL: Record<string, Relation> = { open: "open", claimed: "claimed", sending: "sent", sent: "sent", done: "done", dropped: "dropped" };
function itemHit(it: Item, key: string): Hit | undefined {
	const relation = POOL[it.state], match = sameTicket(it.task.metadata?.ticket, key) ? "ticket" : tokenIn(it.task.subject, key) ? "subject" : undefined;
	if (!relation || !match || it.dispatch) return; // A dispatched item is seen only by towers and its lineages (TD-F008).
	const { claim, away, from } = it;
	const holder = relation === "claimed" && claim && !claim.by.startsWith("script:") ? claim.by : undefined, when = relation === "claimed" ? claim?.at : relation === "sent" ? away?.at : it.posted.at;
	return { kind: "pool", relation, match, ...(holder ? { session: holder } : {}), ...(relation === "sent" && away ? { device: clean(away.label, 40) } : {}), item: it.id, ...(when !== undefined ? { at: when } : {}),
		evidence: [{ source: "pool", state: it.state, ...(claim && !holder ? { by: clean(claim.by, 40) } : {}), ...(away?.remote ? { remote: clean(away.remote.state, 20), ...(away.remote.holder ? { holder: clean(away.remote.holder, 40) } : {}) } : {}), ...(from ? { from: clean(from.label, 40) } : {}) }] };
}
/** Scope both ticket reservations and work items by pool: a team main can hold work in another project. */
export async function poolHits(stateDir: string, key: string, { includePool, ticketProject }: PoolScope): Promise<Hit[]> {
	const all = readPools(stateDir), pools = includePool ? (await Promise.all(all.map(async p => await includePool(p.project) ? [p] : []))).flat() : all;
	const claims = await Promise.all(pools.map(p => ticketOwner(stateDir, p.key, key)));
	const hits: Hit[] = [], matches = new Set<(typeof pools)[number]>();
	for (const p of pools) for (const it of readItems(stateDir, p.key)) {
		const hit = itemHit(it, key);
		if (!hit) continue;
		hits.push(hit);
		const recorded = it.task.metadata?.ticket;
		if (typeof recorded === "string" && recorded.toLowerCase() === key) matches.add(p);
	}
	for (const [i, c] of claims.entries()) if (c) {
		matches.add(pools[i]!);
		hits.push({ kind: "pool", relation: "claimed", match: "ticket", session: c.session, at: c.at, ...(c.uid ? { item: c.uid } : {}), evidence: [{ source: "ticket-claim" }] });
	}
	// Publish only after the full scan: a failed later read could hide a second project.
	if (ticketProject && matches.size === 1) {
		const [p] = matches, project = checkedProject(p!.key, p!.project);
		if (project) ticketProject(project);
	}
	return hits;
}

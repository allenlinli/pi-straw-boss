import type { LinkFact, Taken } from "../claims.ts";
import { restrictLabel } from "../link/text.ts";
import { parseLinks } from "../pool/links.ts";
import { devicePool } from "../pool/store.ts";
import { type CarFile, endOf } from "../train/cars.ts";
import { readWaits } from "./linkwaits.ts";
import type { Slot } from "./record.ts";
import type { Reply, Request } from "./socket.ts";
import { listServices } from "./towerstore.ts";
import { waitResolver } from "./waitresolve.ts";

// What a main's own look cannot read by itself (claimlook.ts, docs/specs/2026-12-24-claims.md): what stands behind the links its todos wait on, and the link waits that were taken and then left (R9). It reads what the server
// already holds, on that look's request; it grants nothing and changes nothing.

export interface ClaimOps { slot: Slot; /** The car book's cars; none while the server still starts. */ cars(): readonly CarFile[] | undefined }
const SESSION = /^[\w.:-]{1,128}$/, LINKS = 200;

/** A link as the claimed-work rules read it. A closed row says nothing of a link the server knows nothing of: that is `unknown`, never `open`. */
export async function linkFacts(stateDir: string, cars: readonly CarFile[], links: readonly string[]): Promise<Record<string, LinkFact>> {
	const resolve = waitResolver(stateDir, [], devicePool(stateDir) ?? [], cars);
	return Object.fromEntries(await Promise.all(links.map(async (link): Promise<[string, LinkFact]> => {
		const f = await resolve(link);
		if (f.state === "open") return [link, { state: f.knownOpen || (!f.unknown && !link.startsWith("todo:")) ? "open" : "unknown" }];
		if (f.state === "ambiguous") return [link, { state: "unknown" }];
		const end = link.startsWith("car:") ? cars.flatMap((c) => (c.car.head.startsWith(link.slice(4)) ? Date.parse(endOf(c)?.at ?? "") : [])).find(Number.isFinite) : undefined;
		return [link, { state: "ended", ...(end !== undefined && { at: end }) }];
	})));
}

/** The waits between this computer and a teammate's that one of `sessions` took (`holder`) or raised (`raiser`) and that stand `taken`, each with the last thing said in its thread. No word of the teammate's goes along, only its device's label. */
export function takenWaits(slot: Slot, sessions: ReadonlySet<string>): Taken[] {
	return listServices(slot).flatMap(({ workspace }) => ((entries) => entries.flatMap((w): Taken[] => {
		const side = w.dir === "in" ? "holder" as const : "raiser" as const, who = side === "holder" ? w.claimedBy : w.raiser;
		if (w.state !== "taken" || !who || !sessions.has(who.id)) return [];
		const notes = entries.flatMap((n) => (n.dir === "in" && n.kind === "notice" && n.re === w.n ? [n.since] : []));
		return [{ id: `L${w.n}`, key: `${workspace}:L${w.n}`, side, label: restrictLabel(w.label), at: Math.max(w.at, w.noted ?? 0, ...notes) }];
	}))(readWaits(slot, workspace).entries));
}

/** The cars of `sessions` that ended, as long as the book keeps them: a car's row leaves its main half an hour after its end. */
export const endedCars = (cars: readonly CarFile[], sessions: ReadonlySet<string>) => cars.flatMap((c) => ((at) => (sessions.has(c.coordinator) && Number.isFinite(at) ? [{ tickets: c.car.tickets, at }] : []))(Date.parse(endOf(c)?.at ?? "")));

/** `claim-facts {sessions, links}`: undefined for another command. */
export function claimsReply(o: ClaimOps, request: Request): Promise<Reply> | undefined {
	if (request.cmd !== "claim-facts") return undefined;
	const { sessions, links } = request as { sessions?: unknown; links?: unknown };
	if (!Array.isArray(sessions) || !sessions.length || sessions.length > 16 || !sessions.every((x) => typeof x === "string" && SESSION.test(x)) || !Array.isArray(links) || links.length > LINKS || !links.every((x) => typeof x === "string" && x.length <= 300 && ![undefined, "invalid"].includes(parseLinks(x) as never)))
		return Promise.resolve({ ok: false, error: `sb: claim-facts takes sessions, and at most ${LINKS} links` });
	const cars = o.cars() ?? [], mine = new Set(sessions as string[]);
	return linkFacts(o.slot.stateDir, cars, links as string[]).then((facts) => ({ ok: true, links: facts, taken: takenWaits(o.slot, mine), ended: endedCars(cars, mine) }), (error: Error) => ({ ok: false, error: error.message }));
}

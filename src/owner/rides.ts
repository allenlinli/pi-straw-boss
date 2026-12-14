import { clean } from "../boardtext.ts";
import { type Hit, type Relation, sameTicket } from "../owner.ts";
import { liveForward } from "../server/carkeep.ts";

interface CarFileLike {
	app: string; coordinator: string; car: { tickets: string[]; head: string };
	states: { state: string; at: string; train?: unknown; carrier?: unknown }[];
}
/** The read-only part of CarBook.ownerRead. A forward has no project or train yet. */
export interface CarRead {
	forwards: readonly { from: string; to: string[]; at: number; slips: readonly { app: string; tickets: string[]; head: string }[] }[];
	lives: readonly { project: string; file: CarFileLike; riding: boolean }[];
	unconfirmed: readonly { project: string; file: CarFileLike }[];
}
/** The project disambiguates two trains with the same code. It never goes into the answer. */
export interface RideHit extends Hit { project?: string }
const carKey = (app: string, head: string) => `${app}\0${head}`;
const terminal = (state?: string) => state === "returned" || state === "dropped" || state === "landed";

/** A receipt in force covers every forward of this car. After a return or drop, only a strictly later forward can start another life. Archived lives need not be in time order. */
export function bookHits(c: CarRead, key: string, now: number): RideHit[] {
	const out: RideHit[] = [], through = new Map<string, number>(), confirmed = new Set<string>();
	const matches = (tickets: string[]) => tickets.some(t => sameTicket(t, key));
	function life(project: string, file: CarFileLike, riding: boolean, history: boolean) {
		const { app, car, coordinator } = file, last = file.states.at(-1);
		if (!last || !matches(car.tickets)) return;
		const id = carKey(app, car.head), name = `${project}\0${id}`, at = Date.parse(last.at);
		if (history) {
			if (confirmed.has(name)) return;
		} else {
			confirmed.add(name);
			const until = last.state === "returned" || last.state === "dropped" ? at : Infinity;
			through.set(id, Math.max(through.get(id) ?? -Infinity, until));
		}
		const train = clean(last.carrier ?? file.states.find(s => s.state === "received")?.train, 40);
		const relation: Relation = terminal(last.state) ? last.state : history ? "unknown" : riding ? "riding" : "waiting";
		out.push({ project, kind: "car", relation, match: "ticket", session: coordinator, app, head: car.head, ...(train ? { train } : {}),
			state: history ? "unconfirmed (restart)" : last.state, ...(Number.isFinite(at) ? { at } : {}),
			evidence: [{ source: "carbook", state: last.state, ...(train ? { train } : {}), ...(history ? { unconfirmed: "restart" } : {}) }] });
	}
	for (const l of c.lives) life(l.project, l.file, l.riding, false);
	for (const u of c.unconfirmed) life(u.project, u.file, false, true);
	for (const f of c.forwards) {
		if (!liveForward(f, now)) continue;
		for (const { app, head, tickets } of f.slips) if (matches(tickets) && f.at > (through.get(carKey(app, head)) ?? -Infinity)) {
			out.push({ kind: "car", relation: "forwarded", match: "ticket", session: f.from, app, head, state: "forwarded", at: f.at, evidence: [{ source: "carbook", state: "forwarded", ...(f.to[0] ? { to: f.to[0] } : {}) }] });
		}
	}
	return out;
}

/** The sources are independent snapshots. Ended rides, removals and terminal car states supersede active sightings only for that exact ride of the queried ticket. */
export function reconcile(hits: RideHit[]): Hit[] {
	const rides = new Map<string, { board?: Relation; left?: string }>();
	const ride = (h: RideHit) => h.project && h.train && h.app && h.head ? `${h.project}\0${h.train}\0${carKey(h.app, h.head)}` : undefined;
	for (const h of hits) {
		const id = ride(h);
		if (!id) continue;
		const r = rides.get(id) ?? {};
		if (h.kind === "train" && h.relation !== "dropped") r.board = h.relation;
		if ((h.kind === "train" && h.relation === "dropped") || (h.kind === "car" && terminal(h.state))) r.left = h.relation;
		rides.set(id, r);
	}
	return hits.map(row => {
		const { project: _, ...hit } = row, r = rides.get(ride(row) ?? "");
		if (!r) return hit;
		if (hit.kind === "integrator" && (r.board || r.left)) hit.relation = "done";
		if (hit.kind === "train" && r.left && hit.relation !== "dropped" && !(hit.relation === "landed" && r.left === "landed")) {
			hit.relation = "done";
			if (hit.state !== "ended") hit.state = r.left;
		}
		if (hit.kind === "car" && hit.state === "received" && (r.left || (r.board && r.board !== "riding"))) hit.relation = "unknown";
		return hit;
	});
}

/** Absence from this book is not evidence that nobody resent the slip on another host or before a restart. */
export function resendHint(ticket: string, hits: Hit[], incomplete: boolean): string | undefined {
	const cars = new Set<string>(), resolved = new Set<string>();
	for (const h of hits) {
		if (h.kind !== "car" && h.kind !== "train" && h.kind !== "integrator") continue;
		if (!h.app || !h.head) { incomplete = true; continue; }
		if (h.state === "unconfirmed (restart)" || h.relation === "unknown") incomplete = true;
		const id = `${h.app}@${h.head}`;
		cars.add(id);
		if (["forwarded", "waiting", "riding", "landed"].includes(h.relation)) resolved.add(id);
	}
	const missing = [...cars].filter(id => !resolved.has(id));
	if (!incomplete && !missing.length) return;
	const target = missing.length === 1 ? missing[0] : cars.size === 1 ? [...cars][0] : "the app and full SHA";
	const id = ticket.startsWith("#") ? `'${ticket}'` : ticket;
	return `unknown beyond the records shown here. If this is not the train or integrator host, run cli.mjs owner ${id} --json there and check ${target}.`;
}

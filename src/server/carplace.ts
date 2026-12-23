import { type CarFile, endOf, type SlipFacts, type StateEntry } from "../train/cars.ts";
import type { ForwardRecord } from "./carbook.ts";
import type { TodoLife } from "./cartodos.ts";

// Which of a sender's slips for one branch counts (docs/specs/2026-12-23-car-settle.md): a newer head takes the place of the older one, whichever the integrator answers first. Pure.

/** The todo a car goes with: what the session found, else what the slip says; `none` when there is none. */
export const uidOf = (life: TodoLife): string | undefined => life.notice?.todo?.uid ?? life.file.todo;
export const cameBack = (life: TodoLife) => { const end = endOf(life.file); return end && end.state !== "landed" ? end : undefined; };
type Place = Pick<SlipFacts, "app" | "branch" | "head">;
const placeOf = ({ app, car }: CarFile): Place => ({ app, branch: car.branch, head: car.head });
/** The same work sent again: a new head of the branch, or the head with its branch corrected. */
const samePlace = (a: Place, b: Place) => a.app === b.app && (a.branch === b.branch || a.head === b.head);
/** When the sender said that the car carries its todo. */
export const sentAt = ({ file, notice }: TodoLife) => Date.parse(notice?.todo?.since ?? file.sent ?? file.states[0]!.at);
const refused = (s: SlipFacts) => Boolean(s.over || s.problems?.length);

/** Whether the integrator still owes a slip its answer: its head neither rides nor was answered since, and no later slip of its sender took its place. */
export const slipWaits = (f: ForwardRecord, s: SlipFacts, lives: readonly TodoLife[], forwards: readonly ForwardRecord[]): boolean => !refused(s)
	&& !lives.some((l) => l.file.app === s.app && l.file.car.head === s.head && ((l.file.states.some((x) => x.state === "received") && !cameBack(l)) || Date.parse(l.file.states.at(-1)!.at) >= f.at))
	&& !forwards.some((g) => g.at > f.at && g.from === f.from && g.slips.some((x) => !refused(x) && samePlace(x, s)));

/** What took the place of a car: the later slip of the same todo, as a car, or by its head while it waits for its answer. Only the last one's return opens the todo. */
export function replacedBy(life: TodoLife, lives: readonly TodoLife[], forwards: readonly ForwardRecord[]): { head: string; car?: TodoLife } | undefined {
	const uid = uidOf(life), since = sentAt(life), mine = placeOf(life.file);
	if (!uid || uid === "none") return undefined;
	const slip = forwards.flatMap((f) => (f.at > since ? f.slips.filter((s) => s.todo === uid && samePlace(s, mine) && slipWaits(f, s, lives, forwards)) : [])).at(-1);
	if (slip) return { head: slip.head };
	const car = lives.filter((l) => l !== life && uidOf(l) === uid && samePlace(placeOf(l.file), mine) && sentAt(l) > since).sort((a, b) => sentAt(a) - sentAt(b)).at(-1);
	return car && { head: car.file.car.head, car };
}

const headOf = (l: TodoLife) => l.file.car.head;
/** Whether a car of this head may still land: one rides, for whichever app, or a slip of it has no answer yet. `sender`: only that session's. */
export const headRides = (head: string, lives: readonly TodoLife[], forwards: readonly ForwardRecord[], sender?: string): boolean =>
	lives.some((l) => headOf(l) === head && !endOf(l.file) && (!sender || l.file.coordinator === sender)) || forwards.some((f) => (!sender || f.from === sender) && f.slips.some((s) => s.head === head && slipWaits(f, s, lives, forwards)));
/**
 * The last landing of a head, once nothing of it is left to land. `car:<sha>` is one link for every app the head rides for, so what waits on it goes on only then. A car that came back holds it until the car in its place has landed; `uid`: of
 * one todo's cars, whose list has a link of its own for that car. The time is after every return, since a list lets a return outweigh a landing dated before it.
 */
export function headLanded(head: string, lives: readonly TodoLife[], forwards: readonly ForwardRecord[], uid?: string): { end: StateEntry; at: number } | undefined {
	if (headRides(head, lives, forwards)) return undefined;
	const all = lives.filter((l) => headOf(l) === head && (uid === undefined || uidOf(l) === uid)), now = all.filter((l) => !all.some((o) => o.project === l.project && o.file.app === l.file.app && sentAt(o) > sentAt(l)));
	const held = now.some((l) => { const by = cameBack(l) && replacedBy(l, lives, forwards); return cameBack(l) && !(uid === undefined ? by?.car && endOf(by.car.file)?.state === "landed" : by); });
	const end = now.flatMap((l) => endOf(l.file) ?? []).filter((e) => e.state === "landed").sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).at(-1);
	return held || !end ? undefined : { end, at: Math.max(Date.parse(end.at), ...all.flatMap((l) => { const back = cameBack(l); return back ? [Date.parse(back.at) + 1] : []; })) };
}
/** The ledger's answers to a receipt that leave the car without a todo. */
export const LOST: readonly string[] = ["none", "unknown", "invalid", "refused"];
/** The cars a todo that was handed over is with now, by its uid or by `<session>#<number>`; none while its own list still has it. `waits`: a slip of it has no answer yet. */
export function carsOfTodo(ref: string, lives: readonly TodoLife[], forwards: readonly ForwardRecord[]): { cars: TodoLife[]; waits: boolean; holder: string } | undefined {
	const [session, n] = ref.split("#"), holder = (l: TodoLife) => l.notice?.todo?.holder ?? l.file.coordinator, went = (l: TodoLife) => l.notice?.todo?.done.received;
	const mine = lives.filter((l) => (n === undefined ? uidOf(l) === ref : holder(l).startsWith(session!) && went(l)?.id === Number(n))), by = mine.map((l) => cameBack(l) && replacedBy(l, lives, forwards)), cars = mine.filter((_, i) => !by[i]), uid = mine[0] && uidOf(mine[0]);
	return !mine.length || cars.some((l) => !went(l) || LOST.includes(went(l)!.how)) ? undefined : { cars, waits: forwards.some((f) => f.slips.some((s) => s.todo === uid && slipWaits(f, s, lives, forwards))), holder: holder(mine.at(-1)!) };
}

import { type CarFile, endOf, type SlipFacts } from "../train/cars.ts";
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

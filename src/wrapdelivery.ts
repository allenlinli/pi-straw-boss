import { lstatSync, readdirSync } from "node:fs";
import { carsDir, trainboardDir } from "./train/board.ts";
import { type CarFile, endOf } from "./train/cars.ts";
import { isName } from "./train/spec.ts";
import { listCars } from "./trainboard.ts";

// Where a wrapped goal was delivered (docs/specs/2026-12-15-wrap-delivery.md): the shape of boss_wrap's `delivery` (WD-D1), its line, tag and dialog title (WD-D5, WD-D7), and the cars of this session it is checked
// against (WD-D3). Pure but for the car files, which are read bounded and fail-closed: a folder or file sb cannot read never makes a wrap car-tracked.

export const DELIVERY_STATES = ["deployed", "not-needed", "pending"] as const;
export type DeliveryState = (typeof DELIVERY_STATES)[number];
export interface Delivery { state: DeliveryState; evidence: string; owner?: string; tracked?: string }
const MAX_PROJECTS = 64, READ_BYTES = 4 * 1024 * 1024;
const fold = (value: unknown) => (typeof value === "string" ? value.replace(/\s+/g, " ").trim() : "");
const fits = (value: string, max: number) => value.length >= 1 && value.length <= max;

/** The delivery with its texts folded to one line, or every problem of its shape. */
export function deliveryOf(raw: unknown): { delivery?: Delivery; problems: string[] } {
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { problems: ["delivery is required: {state: deployed, not-needed or pending; evidence}, and for pending also owner and tracked"] };
	const r = raw as Record<string, unknown>, state = r.state as DeliveryState, evidence = fold(r.evidence), owner = fold(r.owner), tracked = fold(r.tracked), problems: string[] = [];
	if (!DELIVERY_STATES.includes(state)) problems.push("delivery.state must be deployed, not-needed or pending");
	if (!fits(evidence, 300)) problems.push("delivery.evidence must be 1 to 300 characters: for deployed the target, the version or SHA and the check that saw it run there; for not-needed why the goal ships nothing; for pending the step that remains");
	if (state === "pending" && !fits(owner, 80)) problems.push("delivery pending needs owner, who takes the next step (boss, a session, train, a person): 1 to 80 characters");
	if (state === "pending" && !fits(tracked, 120)) problems.push("delivery pending needs tracked, where that step is tracked (a ticket key, a PR, a car's ticket or head, a pool item): 1 to 120 characters");
	return problems.length ? { problems } : { delivery: { state, evidence, ...(state === "pending" && { owner, tracked }) }, problems };
}

const detail = (d: Delivery) => (d.state === "pending" ? `owner ${d.owner}; tracked ${d.tracked}; ${d.evidence}` : d.evidence);
/** The start of the milestone and of the opener's copy (WD-D7). */
export const deliveryTag = (d: Delivery) => `[delivery ${d.state}: ${detail(d)}]`;
/** The first line of the boss's dialog and of a wrap question sent through the tower (WD-D5). */
export const deliveryLine = (d: Delivery) => `Delivery: ${d.state} — ${detail(d)}`;
/** The dialog title's end (WD-D5). */
export const deliveryTitle = (d: Delivery) => (d.state === "deployed" ? "(deployed)" : d.state === "not-needed" ? "(no deploy needed)" : `(NOT DEPLOYED: ${d.owner})`);

interface Mine { file: CarFile; sure: boolean }
/** What the cars of this session say of a delivery: the refusals (WD-D3 a, c), whether a car follows it (car-tracked, b), and why sb could not read every car file when it could not. */
export interface CarCheck { refusals: string[]; tracked: boolean; unread?: string }

/** The cars this session coordinates under `<state>/trainboard/<project>/cars/`: `sure` when its project's folder was read whole, and the first folder or file that was not. */
function carsOf(stateDir: string, session: string): { mine: Mine[]; unread?: string } {
	const mine: Mine[] = [], code = (error: unknown) => (error as NodeJS.ErrnoException).code ?? "error";
	let projects: string[], unread: string | undefined, whole = true;
	try {
		const root = trainboardDir(stateDir), stat = lstatSync(root, { throwIfNoEntry: false }); // RV-F002: a link is not followed, the root's no more than a project's or a cars folder's
		if (!stat) return { mine };
		if (!stat.isDirectory()) return { mine, unread: `the trainboard folder is ${stat.isSymbolicLink() ? "a link" : "not a folder"}` };
		projects = readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory() && isName(e.name)).map((e) => e.name).sort();
	} catch (error) { return code(error) === "ENOENT" ? { mine } : { mine, unread: `the trainboard folder cannot be listed (${code(error)})` }; }
	if (projects.length > MAX_PROJECTS) (unread = `more than ${MAX_PROJECTS} trainboard projects`, whole = false, projects = projects.slice(0, MAX_PROJECTS));
	const budget = { left: READ_BYTES };
	for (const project of projects) {
		let problem: string | undefined, cars: CarFile[] = [];
		try {
			const dir = carsDir(stateDir, project), stat = lstatSync(dir, { throwIfNoEntry: false });
			if (!stat) continue;
			if (!stat.isDirectory()) problem = "is not a folder";
			else {
				readdirSync(dir); // listCars reads an unlistable folder as empty
				const listing = listCars(stateDir, project, { budget }), bad = listing.unreadable[0];
				cars = listing.cars.map((c) => c.file);
				problem = listing.truncated ? "holds more car files than sb reads" : bad && `holds a file sb cannot read (${bad.file}: ${bad.reason.slice(0, 120)})`;
			}
		} catch (error) { problem = `cannot be read (${code(error)})`; }
		if (problem) unread ??= `the cars folder of ${project} ${problem}`;
		for (const file of cars) if (file.coordinator === session) mine.push({ file, sure: whole && !problem });
	}
	return { mine, ...(unread && { unread }) };
}

const esc = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const label = (f: CarFile) => `car ${f.car.tickets[0] ?? "?"} (${f.car.head.slice(0, 12)})`;
const inFlight = (f: CarFile) => f.states.some((s) => s.state === "received") && !endOf(f);
/** Whether `tracked` names the car: its first ticket as a whole word, or a prefix of its head of 12 to 40 hex digits. */
function names(tracked: string, f: CarFile): boolean {
	const ticket = f.car.tickets[0], heads = tracked.toLowerCase().match(/(?<![0-9a-f])[0-9a-f]{12,40}(?![0-9a-f])/g) ?? [];
	return heads.some((h) => f.car.head.startsWith(h)) || (!!ticket && new RegExp(`(?<![\\w-])${esc(ticket)}(?![\\w-])`, "i").test(tracked));
}
const NEXT: Record<string, string> = {
	landed: "landed already, so no car notice follows it: if it runs on its target, use state deployed with the check that saw it; else pending, tracked where its deploy is",
	returned: "was returned: rework it and send a new car slip, then name the new car once it is received; or hand the rework on and track it there",
	dropped: "was dropped from its train: send it again, or track where it goes next",
};

/** The car checks of WD-D3 for this session's delivery, on what sb could read. */
export function carsAtWrap(stateDir: string, session: string, d: Delivery): CarCheck {
	const { mine, unread } = carsOf(stateDir, session), flying = mine.filter((c) => inFlight(c.file));
	if (d.state !== "pending") {
		const one = flying.length === 1, tickets = flying.map((c) => c.file.car.tickets[0] ?? c.file.car.head.slice(0, 12)).join(" ");
		const refusals = flying.length ? [`${flying.map((c) => label(c.file)).join(", ")} of yours ${one ? "was" : "were"} received and ${one ? "has" : "have"} not landed: wrap with delivery {state: "pending", owner: "train", tracked: "${tickets}", evidence: the step that remains}`] : [];
		return { refusals, tracked: false, ...(unread && { unread }) };
	}
	const named = mine.filter((c) => names(d.tracked!, c.file)), followed = named.filter((c) => inFlight(c.file));
	if (followed.length) return { refusals: [], tracked: !unread && followed.every((c) => c.sure), ...(unread && { unread }) }; // RV-F004: any folder left unread, in any project, ends car-tracking (Behavior 5)
	const refusals = named.flatMap((c) => { const end = endOf(c.file); return end ? [`${label(c.file)} ${NEXT[end.state]}`] : []; });
	return { refusals, tracked: false, ...(unread && { unread }) };
}

import { ANSWER_MS, type Place, placesOf, unanswered } from "../src/lineforecast.ts";
import type { LinesView } from "../src/lineview.ts";
import type { Net } from "../src/contracts/snapshot.ts";
import { m } from "./sentences.ts";

// What the page shows of the resource lines outside the roster (gui/roster.ts, a chunk of its own): each session's place on its card, and the button that opens the roster, which counts the turns that need the boss.

/** Every session's places, by its key. */
export const placesIn = (net: Pick<Net, "lines">): Map<string, Place[]> => placesOf(net.lines?.lines ?? []);
/** One line for all the places of a session, as in the Herdr sidebar (src/server/linesign.ts): the nearest, and how many more there are. */
export function sayPlace([first, ...more]: readonly Place[]): string {
	const { line, at, place } = first!;
	return `${at === "using" ? m.turn_using({ line }) : at === "offered" ? m.turn_offered({ line }) : place === undefined ? m.turn_waiting({ line }) : m.turn_place({ line, n: place })}${more.length ? ` +${more.length}` : ""}`;
}

const holders = (v: LinesView | undefined) => (v?.lines ?? []).flatMap((l) => l.holders);
export const needing = (v: LinesView | undefined, now: number) => holders(v).filter((h) => unanswered(h, now)).length;
/** When the next turn may begin to need him, if nothing changes until then: a snapshot comes only when something does. */
export const nextNeed = (v: LinesView | undefined, now: number): number | undefined => {
	const at = holders(v).flatMap(({ entry: e }) => (e?.kind === "join" && e.state === "held" && e.startedAt !== undefined ? [Math.max(e.startedAt + e.cap, (e.asked ?? e.startedAt + e.cap) + ANSWER_MS)] : [])).filter((t) => t > now);
	return at.length ? Math.min(...at) : undefined;
};

/** The button to the roster: there while the server keeps lines; it carries a count only for turns over their cap that nobody answers for. `changed`: that count changed with the time. */
export function mountRosterButton(button: HTMLElement, o: { now(): number; later(fn: () => void, ms: number): unknown; cancel(id: unknown): void; changed(): void }) {
	let last: LinesView | undefined, timer: unknown, needs = 0;
	const label = button.querySelector<HTMLElement>("span")!, badge = button.querySelector<HTMLElement>("b")!;
	const draw = () => {
		needs = needing(last, o.now());
		button.hidden = !last;
		label.textContent = m.roster_open();
		badge.hidden = !needs;
		badge.textContent = needs ? String(needs) : "";
		button.title = m.roster_open_title();
		button.setAttribute("aria-label", needs ? m.roster_open_need({ count: needs }) : m.roster_open());
		o.cancel(timer);
		const at = nextNeed(last, o.now());
		timer = at === undefined ? undefined : o.later(() => { draw(); o.changed(); }, Math.min(at - o.now(), 0x7fffffff));
	};
	return { net(net: Pick<Net, "lines">) { last = net.lines; draw(); }, needs: () => needs > 0 };
}

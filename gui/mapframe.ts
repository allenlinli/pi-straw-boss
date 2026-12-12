import { m } from "./sentences.ts";

export const mapTotals = (bases: number, sessions: number) => bases
	? `${m.map_bases({ count: bases })} · ${m.map_sessions({ count: sessions })}` : m.map_none();

/** Move the existing controls, never copies: their routes, state, news dots and handlers travel with them. */
export function mapFrame(el: (id: string) => HTMLElement) {
	const hud = el("hud"), pop = el("bar-pop"), head = el("head-btn"), prefs = el("prefs"), more = el("bar-more");
	const acts = pop.querySelector<HTMLElement>(".bar-acts")!;
	let home: boolean | undefined, compact = false;
	return (map: boolean, phone: boolean) => {
		if (home === map && compact === phone) return;
		const focused = document.activeElement;
		if (pop.matches(":popover-open")) pop.hidePopover();
		if (home !== map) {
			if (map) {
				el("map-key").append(el("stats"), el("legend"));
				hud.insertBefore(el("link"), el("alert-row"));
				hud.insertBefore(more, el("map-last"));
			} else {
				hud.insertBefore(el("stats"), el("alert-row"));
				el("bar").append(el("legend"));
				hud.insertBefore(el("link"), el("map-last"));
				hud.insertBefore(more, el("zen-enter"));
			}
		}
		if (map && !phone) el("map-nav").append(head);
		else acts.insertBefore(head, el("dismiss-all"));
		if (map && phone) acts.append(prefs);
		else hud.insertBefore(prefs, el(map ? "map-last" : "zen-enter"));
		if (focused === prefs || focused === head || focused === more || pop.contains(focused)) {
			if (phone && (pop.contains(focused) || focused === more)) more.focus();
			else if (focused === more) (head.hidden ? prefs : head).focus();
			else if (focused instanceof HTMLElement) focused.focus();
		}
		home = map;
		compact = phone;
	};
}

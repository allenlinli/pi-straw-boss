import type { Route } from "./router.ts";
import { m } from "./sentences.ts";

export const mapTotals = (bases: number, sessions: number) => bases
	? `${m.map_bases({ count: bases })} / ${m.map_sessions({ count: sessions })}` : "";

/** Move the existing controls, never copies: their routes, state, news dots and handlers travel with them. */
export function mapFrame(el: (id: string) => HTMLElement) {
	const hud = el("hud"), pop = el("bar-pop"), head = el("head-btn"), prefs = el("prefs"), more = el("bar-more");
	const tab = el("map-tab"), acts = pop.querySelector<HTMLElement>(".bar-acts")!, dismiss = el("dismiss-all"), auto = el("auto-sw"), roster = el("roster-open");
	let previous: "map" | "settings" | "detail" | undefined, compact = false;
	return (route: Route["view"], phone: boolean) => {
		const view = route === "settings" || route === "map" ? route : "detail", tabs = view !== "detail";
		const focused = document.activeElement, changed = previous !== view || compact !== phone;
		more.hidden = !tabs && dismiss.hidden && head.hidden && auto.hidden && roster.hidden;
		if ((changed || more.hidden) && pop.matches(":popover-open")) pop.hidePopover();
		if (!changed) return;
		if (previous !== view) {
			view === "map" ? tab.setAttribute("aria-current", "page") : tab.removeAttribute("aria-current");
			view === "settings" ? prefs.setAttribute("aria-current", "page") : prefs.removeAttribute("aria-current");
			if (tabs) {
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
		acts.hidden = view === "settings";
		if (acts.hidden && phone) pop.append(head, prefs); // navigation stays outside the hidden map actions
		else {
			if (tabs && !phone) el("map-nav").append(head);
			else acts.insertBefore(head, dismiss);
			if (tabs && phone) acts.append(prefs);
			else hud.insertBefore(prefs, el(tabs ? "map-last" : "zen-enter"));
		}
		if (focused === tab && (phone || !tabs)) hud.querySelector<HTMLElement>(".brand")!.focus();
		else if (focused === prefs || focused === head || focused === more || pop.contains(focused)) {
			if (phone && (pop.contains(focused) || focused === more)) more.focus();
			else if (focused === more) (head.hidden ? prefs : head).focus();
			else if (focused instanceof HTMLElement) focused.focus();
		}
		previous = view;
		compact = phone;
	};
}

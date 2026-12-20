import type { GuiLinkStatus } from "../src/link/guistatus.ts";
import type { Net } from "../src/contracts/snapshot.ts";
import { h } from "./dom.ts";
import { outageLine } from "./linkmodel.ts";
import { explanation, usage } from "./linkusage.ts";
import { m } from "./sentences.ts";
import { CONNECTING, type Status } from "./stream.ts";

type Active = Extract<GuiLinkStatus, { state: "active" }>;
const presence = ({ known, online, teams }: Active) => !teams ? m.link_home_none() : !online ? m.link_home_empty()
	: m.link_home_online({ online: String(online), known: String(known) });

/** The counts already describe distinct devices and requests. Look up only the authorized display names. */
function activity(net: Net, local: boolean) {
	const s = net.linkStatus;
	if (s?.state === "not_configured") return local ? m.link_home_local_setup() : m.link_home_setup();
	if (s?.state !== "active") return explanation(s?.state);
	const lines = [presence(s)];
	if (s.pending) lines.push(m.link_home_decisions({ count: s.pending }));
	if (s.joins) lines.push(m.link_home_joins({ count: s.joins }));
	if (s.notices) lines.push(m.link_home_notices({ count: s.notices }));
	if (!s.pending && !s.joins && !s.notices && s.online && !s.outages.length) lines.push(m.link_home_quiet());
	for (const { team, minutes } of s.outages) {
		const label = net.link?.alerts.find((a) => a.team === team && a.kind === "unreachable")?.teamName
			|| net.link?.allies.find((a) => a.team === team)?.teamName;
		lines.push(label ? outageLine(label, minutes) : m.link_home_down());
	}
	return lines.join(" · ");
}

/** One region, even while the connection guard makes the shell inert. Only a new snapshot can freshen it, never a ping or a theme repaint. */
export function mountLinkHome(slot: HTMLElement, overlay: HTMLElement, openTeams: () => void, local = false) {
	const badge = h("strong", { class: "link-usage", role: "status" }), detail = h("span", { class: "link-activity" });
	const entry = h("a", { class: "link-entry", href: "settings/teams", "data-route": "settings/teams" },
		h("span", { class: "link-wide" }, m.link_open_teams()), h("span", { class: "link-compact" }, m.link_tile_title()), h("span", { "aria-hidden": "true" }, " ›"));
	const region = h("section", { class: "link-summary", "aria-label": m.link_name() }, h("b", null, m.link_name()), badge, detail, entry);
	const dialog = overlay.closest("dialog"), retry = dialog?.querySelector("#connect-retry");
	let target: HTMLElement | undefined, connection = CONNECTING, state: GuiLinkStatus | undefined;
	let line = "", at: number | undefined, stale = false, restoreOnReturn = false;
	const lastReport = () => at === undefined ? "" : m.link_home_last({ time: new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", hourCycle: "h23" }) });
	// An automatic first reconnect only focused the guard. Remember explicit Retry even if a tap didn't focus it.
	retry?.addEventListener("click", () => { restoreOnReturn = true; }, true);
	// connect.ts contains events inside the modal. Route a plain click there without reloading a disconnected page.
	entry.addEventListener("click", (event) => {
		if (target !== overlay || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
		event.preventDefault();
		restoreOnReturn = true;
		openTeams();
		dialog?.querySelector<HTMLElement>("#connect-text")?.focus({ preventScroll: true });
	});
	function paint(focused = false) {
		const { state: page } = connection, live = page === "live", host = live ? slot : overlay;
		if (host !== target) {
			const restore = focused || document.activeElement === entry;
			(target = host).append(region);
			if (restore) entry.focus({ preventScroll: true });
		}
		const loading = page === "connecting", expired = stale || !live;
		const title = loading ? m.loading() : !expired ? usage(state?.state)
			: page === "offline" || page === "replaced" ? m.link_home_stale() : m.link_home_updating();
		if (badge.textContent !== title) badge.textContent = title;
		const tone = expired ? "stale" : state?.state ?? "unknown";
		if (badge.dataset.state !== tone) badge.dataset.state = tone;
		let text = line || m.link_unknown_reason();
		if (loading) text = m.link_home_loading();
		else if (expired && at !== undefined) text = lastReport() + (state?.state === "active" ? ` · ${presence(state)}` : "");
		if (detail.textContent !== text) detail.textContent = text;
	}
	return {
		lastReport,
		net(net: Net) {
			at = Date.now();
			state = net.linkStatus;
			line = activity(net, local);
			stale = false;
			paint();
		},
		status(next: Status, guard?: (status: Status) => void) {
			const focused = document.activeElement === entry;
			restoreOnReturn ||= focused || document.activeElement === retry || connection.state === "live";
			const returning = target === overlay && next.state === "live" && restoreOnReturn && dialog?.contains(document.activeElement);
			guard?.(next); // showModal and close can both move focus before the region changes parents
			if (next.problem || (connection.state === "live" && next.state !== "live")) stale = true;
			connection = next;
			paint(focused && next.state !== "live");
			// The previous entry was inside the closed guard until paint moved it. Never replace a valid restoration.
			if (returning) for (const control of [entry, document.getElementById("settings-title"), document.querySelector<HTMLElement>(".brand"), document.querySelector<HTMLElement>(".zen-menubtn")]) {
				if (document.activeElement !== document.body && !dialog?.contains(document.activeElement)) break;
				control?.focus({ preventScroll: true });
			}
		},
	};
}

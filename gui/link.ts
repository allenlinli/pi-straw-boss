import type { GuiLinkStatus } from "../src/link/guistatus.ts";
import type { LinkView } from "../src/link/holdertypes.ts";
import { explanation, usage } from "./linkusage.ts";
import { h } from "./dom.ts";
import type { Tile } from "./layer.ts";
import { m } from "./sentences.ts";
import { button, teamActions } from "./teamactions.ts";
import { teamForms } from "./teamforms.ts";
import { teamInvites } from "./teaminvites.ts";
import { teamRead } from "./teamread.ts";
import { teamRoster } from "./teamroster.ts";

/** A paired device can read Teams; control.ts decides which requests reach the holder. */
export function linkTile(local: boolean): Tile {
	let panel: ReturnType<typeof mount> | undefined;
	return { id: "link", title: m.link_tile_title(), icon: "tower", body: () => (panel = mount(local)).root, closed: () => panel?.close() };
}

function mount(local: boolean) {
	const root = h("div", { class: "teams-tile" }), status = h("p", { class: "link-status", role: "status" });
	const readStatus = h("p", { class: "link-status link-read", role: "status" });
	const head = h("div", { class: "link-head" }), requests = h("div", { class: "link-requests" }), teams = h("div", { class: "link-teams" });
	const badge = h("strong", { class: "link-usage", role: "status" }), info = h("div", null), mode = h("strong", { class: "link-mode" });
	head.append(h("div", { class: "link-title" }, h("b", null, m.link_name()), badge), info, mode);
	const base = [head, status, readStatus, teams, requests];
	function show(state: GuiLinkStatus["state"], managed = false, admin = false) {
		const name = usage(state), note = !local ? m.link_paired() : managed ? m.link_policy_managed() : admin ? m.link_host_admin() : "";
		if (badge.textContent !== name) badge.textContent = name;
		badge.dataset.state = state;
		if (mode.textContent !== note) mode.textContent = note;
	}
	const actions = teamActions(root, status, readStatus, draw, unavailable, local);
	// The forms start folder requests, so build them only after a successful reading on the host.
	function panel(editable: boolean) {
		const read = teamRead(editable);
		const invites = editable ? teamInvites(actions.act, status) : undefined;
		const roster = teamRoster(invites && { act: actions.act, invite: invites.invite });
		const forms = editable ? teamForms(actions.act, status) : undefined;
		const shortcuts = h("div", { class: "link-shortcuts" });
		if (invites && forms) {
			for (const box of [forms.createBox, forms.joinBox]) {
				const summary = box.querySelector("summary")!;
				shortcuts.append(button(summary.textContent, () => {
					box.open = true;
					summary.focus();
					box.scrollIntoView({ block: "start" });
				}));
			}
			head.append(shortcuts);
			root.append(invites.shown, invites.list, forms.createBox, forms.joinBox);
		}
		const paint = (v: LinkView, reading?: GuiLinkStatus) => {
			const { redraw, prefill } = read(v);
			invites?.update(v.invites, redraw);
			forms?.drawJoin(v.join);
			if (forms && prefill) { forms.prefill(prefill); actions.clearPrefill(); }
			forms?.defaults(v.label, v.relay);
			const cards = redraw && roster.cards(v.teams);
			roster.updateRelays(v, reading);
			if (!cards) return;
			info.replaceChildren(h("p", null, h("b", null, v.label), " ", h("small", { class: "link-short", title: v.deviceId }, v.short), " · ", m.link_device_id_is(), " ", h("code", null, v.deviceId)));
			requests.replaceChildren(...v.joinRequests.map(roster.requestCard));
			teams.replaceChildren(...(cards.length ? cards : [h("p", { class: "chat-empty" }, editable ? m.link_no_teams() : m.link_no_teams_readonly())]));
		};
		return { editable, paint, close() { shortcuts.remove(); invites?.close(); forms?.close(); } };
	}
	let active: ReturnType<typeof panel> | undefined;
	function reset() {
		active?.close();
		active = undefined;
		status.textContent = "";
		root.replaceChildren(...base);
		requests.replaceChildren();
		teams.replaceChildren();
	}
	function unavailable(state: GuiLinkStatus["state"], transient: boolean) {
		if (transient) {
			if (!active) info.querySelector("button")?.remove(); // no setup from a stale reading
			return; // keep the last reading, policy, drafts and focus
		}
		show(state);
		if (active) reset();
		if (state === "not_configured" && info.querySelector("button")) return;
		status.textContent = "";
		if (state !== "not_configured") return info.replaceChildren(h("p", null, explanation(state)));
		info.replaceChildren(h("p", null, local ? m.link_setup_help() : m.link_setup_host()));
		if (local) info.append(button(m.link_setup(), actions.enable, "go"));
	}
	function draw(v: LinkView, reading?: GuiLinkStatus) {
		const state = reading?.state ?? "unknown";
		const managed = reading?.state === "active" && reading.policy === "unattended";
		// A legacy local view has no policy. Keep its existing controls, never promote a known read-only panel on an unknown reading.
		const editable = local && (state === "unknown" ? active?.editable ?? true : state === "active" && !managed);
		if (active?.editable !== editable) reset();
		show(state, managed, editable && v.teams.some((team) => team.self.role === "admin"));
		(active ??= panel(editable)).paint(v, reading);
	}
	show("unknown");
	root.append(...base);
	return { root, close: actions.watch(() => active?.close()) };
}

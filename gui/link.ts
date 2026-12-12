import type { LinkView } from "../src/link/holdertypes.ts";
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
	const base = [head, status, readStatus, requests, teams];
	const actions = teamActions(root, status, readStatus, draw, unavailable);
	// The forms start folder requests, so build them only after a successful reading on the host.
	function panel(editable: boolean) {
		const read = teamRead(editable);
		const invites = editable ? teamInvites(actions.act, status) : undefined;
		const roster = teamRoster(invites && { act: actions.act, invite: invites.invite });
		const forms = editable ? teamForms(actions.act, status) : undefined;
		if (invites && forms) root.append(invites.shown, invites.list, forms.createBox, forms.joinBox);
		const paint = (v: LinkView) => {
			const { redraw, prefill } = read(v);
			invites?.update(v.invites, redraw);
			forms?.drawJoin(v.join);
			if (forms && prefill) { forms.prefill(prefill); actions.clearPrefill(); }
			forms?.defaults(v.label, v.relay);
			if (!redraw) return;
			head.replaceChildren(h("p", null, h("b", null, v.label), " ", h("small", { class: "link-short", title: v.deviceId }, v.short), " · ", m.link_device_id_is(), " ", h("code", null, v.deviceId), !local && h("strong", { class: "link-mode" }, m.link_paired())));
			requests.replaceChildren(...v.joinRequests.map(roster.requestCard));
			teams.replaceChildren(...(v.teams.length ? v.teams.map(roster.teamCard) : [h("p", { class: "chat-empty" }, editable ? m.link_no_teams() : m.link_no_teams_readonly())]));
		};
		return { paint, close() { invites?.close(); forms?.close(); } };
	}
	let active: ReturnType<typeof panel> | undefined;
	function unavailable(setup: boolean) {
		if (!setup || status.textContent !== m.link_setup_wait()) status.textContent = "";
		if (active) {
			active.close();
			active = undefined;
			root.replaceChildren(...base);
			requests.replaceChildren();
			teams.replaceChildren();
		}
		if (!setup) return head.replaceChildren();
		if (head.querySelector("button")) return;
		head.replaceChildren(h("p", null, local ? m.link_setup_help() : m.link_setup_host()));
		if (local) head.append(button(m.link_setup(), actions.enable, "go"));
	}
	function draw(v: LinkView) {
		if (!active) status.textContent = "";
		(active ??= panel(local)).paint(v);
	}
	root.append(...base);
	return { root, close: actions.watch(() => active?.close()) };
}

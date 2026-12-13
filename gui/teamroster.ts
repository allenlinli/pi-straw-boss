import type { JoinRequestView, MemberView, TeamView } from "../src/link/admin.ts";
import { h } from "./dom.ts";
import { lastSeen, outageLine } from "./linkmodel.ts";
import type { GuiLinkStatus } from "../src/link/guistatus.ts";
import type { LinkView } from "../src/link/holdertypes.ts";
import { m } from "./sentences.ts";
import { type Act, button, sure } from "./teamactions.ts";

const roleName = (role: MemberView["role"]) => (role === "admin" ? m.link_role_admin() : m.link_role_member());
const levelName = (level: MemberView["trust"]) => ({ reply: m.link_level_reply, forward: m.link_level_forward, dispatch: m.link_level_dispatch })[level]();

interface TeamControls { act: Act; invite(t: TeamView, forDevice?: string): Promise<void> }

export function teamRoster(edit?: TeamControls) {
	// Each team's invite-by-id draft survives a redraw of the roster.
	const pinned = new Map<string, { open: boolean; text: string }>();
	const requestCard = (r: JoinRequestView) => {
		const title = (r.unattended ? m.link_a_join_unattended : m.link_a_join)({ label: r.label, short: r.short, team: r.teamName });
		if (!edit) return h("div", { class: "link-request" }, h("b", null, title), h("p", { class: "link-host-note" }, m.link_review_host()));
		const { act } = edit;
		const decide = (approve: boolean) => act("decide", { id: r.id, approve });
		return h("div", { class: "link-request" }, h("b", null, title), h("p", null, r.unattended ? m.link_unattended_help() : m.link_words_help({ label: r.label })),
			!r.unattended && h("div", { class: "link-words" }, ...r.sets.map((words, pick) => button(words.join(" "), () => act("decide", { id: r.id, pick }), "later link-set"))),
			h("div", { class: "devices-acts" }, r.unattended && button(m.link_approve(), () => decide(true)), button(r.unattended ? m.link_refuse() : m.link_none_match(), () => decide(false))));
	};
	const trustFor = (mem: MemberView) => {
		if (mem.self) return "";
		if (!edit) return h("span", null, h("span", { class: "link-trust-label" }, m.link_col_trust(), ": "), levelName(mem.trust));
		const trust = h("select", { "aria-label": m.link_trust_for({ name: mem.label }), title: m.link_trust_help() });
		for (const level of ["reply", "forward", "dispatch"] as const) trust.append(new Option(levelName(level), level, false, level === mem.trust));
		trust.onchange = () => void edit.act("trust", { device: mem.id, level: trust.value });
		return trust;
	};
	const memberRow = (t: TeamView, mem: MemberView) => {
		const name = h("td", { class: "link-name" }, h("b", null, mem.label), mem.self && h("em", null, edit ? m.link_you() : m.link_host()), " ", h("small", { class: "link-short", title: mem.id }, mem.short), mem.duplicate && h("em", { class: "link-dup" }, m.link_duplicate()), !mem.labelKnown && h("em", { class: "link-dup" }, m.link_label_unknown()));
		const admin = edit && t.self.role === "admin" && !mem.self;
		return h("tr", { "data-self": String(mem.self), "data-online": String(mem.online) }, name,
			h("td", { class: "nw" }, roleName(mem.role)), h("td", { class: "nw" }, mem.attended ? m.link_attended() : m.link_unattended()),
			h("td", { class: "link-seen" }, mem.self ? "" : lastSeen(mem.seenAgoMs, mem.online)), h("td", { class: "link-trust" }, trustFor(mem)),
			edit && h("td", { class: "link-acts" },
				admin && mem.attended && button(mem.role === "admin" ? m.link_make_member() : m.link_make_admin(), () => edit.act("role", { team: t.team, device: mem.id, role: mem.role === "admin" ? "member" : "admin" })),
				admin && sure(m.link_remove(), m.link_remove_sure(), () => edit.act("remove", { team: t.team, device: mem.id })),
			));
	};
	const relays = new Map<string, { name: string; line: HTMLElement; down: boolean }>();
	const teamCard = (t: TeamView) => {
		const card = h("section", { class: "link-team", "data-status": t.status });
		card.append(h("h3", null, t.name, " ", h("small", null, t.team.slice(0, 6))), h("p", { class: "link-meta" }, `${t.project || m.link_no_project()} · ${t.relay || "?"} · ${t.share === "status" ? m.link_share_status() : m.link_share_presence()} · ${m.link_epoch({ n: String(t.epoch) })}`));
		if (t.status === "stopped") {
			card.append(h("p", { class: "link-warn" }, m.link_a_fork({ team: t.name, reason: t.stoppedWhy ?? "" })));
			if (edit) card.append(sure(m.link_leave(), m.link_leave_sure(), () => edit.act("leave", { team: t.team, force: true })));
			return card;
		}
		const line = h("p", null);
		relays.set(t.team, { name: t.name, line, down: t.relayDown });
		card.append(line);
		if (edit && t.self.role === "admin" && t.secondAdmin.length) {
			card.append(h("div", { class: "link-warn" }, h("p", null, m.link_second_admin()), h("div", { class: "devices-acts" }, ...t.secondAdmin.map((id) => {
				const mem = t.members.find((x) => x.id === id)!;
				return button(m.link_make_admin_of({ name: mem.label }), () => edit.act("role", { team: t.team, device: id, role: "admin" }));
			}))));
		}
		const table = h("table", { class: "link-roster" }, h("thead", null, h("tr", null, ...[m.link_col_device(), m.link_col_role(), m.link_col_kind(), m.link_col_seen(), m.link_col_trust(), ...(edit ? [""] : [])].map((c) => h("th", { scope: "col" }, c)))), h("tbody", null, ...t.members.map((x) => memberRow(t, x))));
		card.append(table);
		if (!edit) return card;
		const { act, invite } = edit;
		const unattended = h("input", { type: "text", maxlength: "26", placeholder: m.link_device_id_placeholder(), "aria-label": m.link_device_id() });
		const typed = pinned.get(t.team) ?? { open: false, text: "" };
		unattended.value = typed.text;
		const remember = () => pinned.set(t.team, { open: !unattendedForm.hidden, text: unattended.value });
		unattended.oninput = remember;
		const unattendedForm = h("form", { class: "link-inline", ...(typed.open ? {} : { hidden: "" }) }, unattended, button(m.link_invite_pinned(), () => invite(t, unattended.value.trim()), "go"));
		unattendedForm.onsubmit = (event) => (event.preventDefault(), void invite(t, unattended.value.trim()));
		const acts = h("div", { class: "devices-acts" },
			t.self.attended && button(m.link_invite(), () => invite(t), "go"),
			t.self.attended && button(m.link_invite_unattended(), () => void ((unattendedForm.hidden = !unattendedForm.hidden), remember(), unattended.focus())),
			t.self.role === "admin" && sure(m.link_rotate(), m.link_rotate_sure(), () => act("rotate", { team: t.team })),
			sure(m.link_leave(), t.onlyAdmin && t.members.length > 1 ? m.link_leave_only_admin_sure() : m.link_leave_sure(), () => act("leave", { team: t.team, force: t.onlyAdmin })),
		);
		card.append(acts);
		if (t.self.attended) card.append(unattendedForm);
		return card;
	};
	// Minutes advance without changing the alert ID. Update only the line, not a focused roster control.
	function updateRelays(v: LinkView, reading?: GuiLinkStatus) {
		for (const [team, { name, line, down }] of relays) {
			const report = reading?.state === "active" ? reading.outages.find((x) => x.team === team)
				: v.alerts.find((a) => a.kind === "unreachable" && a.team === team)?.data;
			const text = down || report ? outageLine(name, report?.minutes) : "";
			line.hidden = !text;
			if (line.textContent !== text) { line.textContent = text; line.className = text ? "link-warn" : ""; }
		}
	}
	return { requestCard, cards(teams: TeamView[]) { relays.clear(); return teams.map(teamCard); }, updateRelays };
}

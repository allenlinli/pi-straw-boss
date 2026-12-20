import type { Pane, Session } from "../herdr.ts";
import { joinedRole } from "./domain/roster.ts";

/** Intercom supplies the location; the first matching pane supplies the role.
 * Keep every joined launcher in reading order, even one not shown in a tab. */
export function sessionRoster(sessions: readonly Session[], panes: readonly Pane[], scope?: { workspaceId: string }) {
	const paneOf = (s: Session) => panes.find(p => p.pane_id === s.herdrLocation?.paneId);
	const sessionAt = (pane: Pane) => sessions.find(s => s.herdrLocation?.paneId === pane.pane_id);
	const live = scope ? sessions.filter(s => s.herdrLocation?.workspace?.id === scope.workspaceId) : sessions;
	const joined = live.flatMap(s => {
		const pane = paneOf(s), role = joinedRole(pane?.tokens?.sb_role);
		return role ? [{ s, pane, role, base: s.herdrLocation?.workspace?.id, tab: s.herdrLocation?.tab }] : [];
	});
	return { joined, paneOf, sessionAt };
}

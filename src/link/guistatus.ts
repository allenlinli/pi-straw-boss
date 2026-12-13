import type { LinkSummary, LinkView } from "./holdertypes.ts";

/** Only a current in-process read can establish activity. A legacy (possibly cached) summary
 * still supplies the old map and notices, never counts. Page connectivity is the browser's. */
export type GuiLinkStatus =
	| { state: "unknown" | "unavailable" | "not_configured" | "waiting" | "refused" }
	| {
		state: "active";
		/** On this computer's own link/state only. The holder still judges each write. */
		policy?: "attended" | "unattended";
		teams: number;
		/** Distinct devices in the holder's listed bases, not a census of every roster. */
		known: number;
		online: number;
		/** Confirms and still-open dialogs. Joins need review on the host, so count them separately. */
		pending: number;
		joins: number;
		notices: number;
		/** Team ID, never a display label. No minutes when only the team's flag was available. */
		outages: { team: string; minutes?: number }[];
	};

/** Alert IDs are the holder's request keys (holdview.ts): a confirm repeats a row of confirms,
 * and the same dialog on two teams is one request from one device. Nothing here creates an alert. */
export function activityCounts(summary: LinkSummary) {
	const pending = new Set(summary.confirms.map((c) => `confirm/${c.dialogId}`)), joins = new Set<string>(), notices = new Set<string>();
	for (const { id, kind, data } of summary.alerts) {
		if (kind === "join-request") joins.add(id);
		else if (kind === "confirm" || (kind === "dialog" && data.closed === undefined && !data.answered)) pending.add(id);
		else notices.add(id);
	}
	return { pending: pending.size, joins: joins.size, notices: notices.size };
}

export function activeStatus(summary: LinkSummary, teams: number, rows?: LinkView["teams"]): GuiLinkStatus {
	const known = new Set<string>(), online = new Set<string>();
	for (const ally of summary.allies) {
		known.add(ally.device);
		if (ally.online) online.add(ally.device);
	}
	const outages = new Map<string, number | undefined>();
	for (const { kind, team, data } of summary.alerts) {
		if (kind === "unreachable") {
			const n = data.minutes;
			if (typeof n === "number" && Number.isSafeInteger(n) && n >= 0) outages.set(team, n);
			else if (!outages.has(team)) outages.set(team, undefined);
		}
	}
	for (const row of rows ?? []) if (row.relayDown && !outages.has(row.team)) outages.set(row.team, undefined);
	return {
		state: "active", teams, known: known.size, online: online.size, ...activityCounts(summary),
		outages: Array.from(outages, ([team, minutes]) => minutes === undefined ? { team } : { team, minutes }),
	};
}

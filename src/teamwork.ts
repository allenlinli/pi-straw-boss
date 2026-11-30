import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
type Registry = Pick<ExtensionAPI, "getAllTools">;
export const hasTeamWork = (pi: Registry): boolean => pi.getAllTools().some(({ name }) => name === "team_work");
/** The tickets the open todos are bound to (`metadata.ticket`), once each; none while no `team_work` tool is registered. */
export function boundTickets(pi: Registry, tasks: readonly Record<string, unknown>[] = []): string[] {
	const ids = new Set<string>();
	for (const { status, metadata } of hasTeamWork(pi) ? tasks : []) {
		if (status !== "pending" && status !== "in_progress") continue;
		if (metadata && typeof metadata === "object" && "ticket" in metadata && typeof metadata.ticket === "string" && metadata.ticket.trim()) ids.add(metadata.ticket.trim());
	}
	return [...ids];
}
export const ticketsLine = (ids: readonly string[]): string => (ids.length ? ` Call team_work handoff for each ticket not yet handed off: ${ids.join(", ")}. Posting requires confirmation.` : "");
export const ticketHandoff = (pi: Registry, tasks: readonly Record<string, unknown>[] = []): string => ticketsLine(boundTickets(pi, tasks));

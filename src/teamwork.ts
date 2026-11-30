// pi-team-work's team_work start seeds the subject as `${ticket.id}: ${ticket.title}`.
// A reference elsewhere is not a binding. Completed tasks travel as evidence, not as work to hand off.
export function ticketHandoff(tasks: readonly Record<string, unknown>[] = []): string {
	const ids = new Set<string>();
	for (const task of tasks) {
		if ((task.status !== "pending" && task.status !== "in_progress") || typeof task.subject !== "string") continue;
		const id = /^([A-Z][A-Z0-9]*-\d+): /.exec(task.subject)?.[1];
		if (id) ids.add(id);
	}
	return ids.size ? ` Call team_work handoff for each ticket not yet handed off: ${[...ids].join(", ")}. Posting requires confirmation.` : "";
}

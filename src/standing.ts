// A standing main, as every caller tells it (docs/how-it-works.md, kinds of main): a pane whose Herdr tokens say `sb_role=main` and `sb_duty=standing`. One check for the job wire's line and approvals,
// the link waits' main list, a box's cap move and a main's close; any session can write its own tokens, so this names a kind of main, it proves nothing about who is at the keyboard.

/** Whether a pane's tokens say it is a standing main. */
export const isStandingPane = (pane: { tokens?: Partial<Record<string, string>> } | undefined): boolean => pane?.tokens?.sb_role === "main" && pane.tokens.sb_duty === "standing";

/** The standing mains of `ws` (every workspace when undefined) that are live: a standing pane, and the pi-intercom session in it. A reading that fails is no live session. */
export async function standingOf(d: { sessions(): Promise<{ id: string; herdrLocation?: { paneId?: string } }[]>; panes(): Promise<{ pane_id: string; workspace_id?: string; tokens?: Partial<Record<string, string>> }[]> }, ws: string | undefined): Promise<string[]> {
	const [sessions, panes] = await Promise.all([d.sessions().catch(() => []), d.panes().catch(() => [])]);
	const ids = panes.filter((p) => (ws === undefined || p.workspace_id === ws) && isStandingPane(p)).map((p) => p.pane_id);
	return sessions.filter((s) => s.herdrLocation?.paneId && ids.includes(s.herdrLocation.paneId)).map((s) => s.id);
}

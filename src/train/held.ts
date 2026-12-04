import { type Board, type BoardRead, boardState, type Life } from "./board.ts";

// A held train (todo #255, the boss 2026-12-04: a train held for a release cut blocked new cars): a train that waits on purpose says so with a `hold` step in progress (spec.ts `KINDS`), and takes no place of the project's
// `maxTrains` while it waits. The step is the train's own todo, so the hold ends when the train moves on: a step it starts beside the hold counts it again, and a hold it forgets to complete keeps the train's lanes and targets held
// (waits.ts) without hiding any work from the count.

/** A live train that waits on purpose (todo #255): a `hold` step in progress and no other step in progress. It keeps what it holds, and takes no `maxTrains` place; a step it starts beside the hold counts it again. */
export const heldOf = (board: Board, life: Life): boolean => boardState(board, life) === "live" && board.steps.some((s) => s.kind === "hold" && s.status === "in_progress") && !board.steps.some((s) => s.kind !== "hold" && s.status === "in_progress");

/** The codes of the live trains of `reads` added to `codes` (the codes the panes name), and the held ones (`heldOf`) taken out of it, whether a pane or a board names them: what counts toward `maxTrains`. Returns the held codes. */
export function placeTrains(reads: readonly BoardRead[], codes: Set<string>, now: number, alive: (board: Board) => boolean): Set<string> {
	const held = new Set<string>();
	for (const r of reads) {
		if (!r.ok) continue;
		const life = { now, alive: alive(r.board), ...(r.end ? { end: r.end } : {}) };
		if (heldOf(r.board, life)) held.add(r.code);
		else if (boardState(r.board, life) === "live") codes.add(r.code);
	}
	for (const code of held) codes.delete(code);
	return held;
}

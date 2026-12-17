import type { Member, Post } from "../server/threads.ts";
import type { Gate } from "./flow.ts";

export interface WaitStatus { as: Member; elapsedMs: number }
export interface Progress {
	phase: "not requested" | "awaiting launch" | "running" | "closed";
	next: Member | "main" | "none";
	reason: string;
	waits: WaitStatus[];
}
export interface ReviewThread {
	id: string; owner: string; reviewer: string; worker: string; created: number; posts: Post[];
	seen: Partial<Record<Member, string>>; gate: Gate;
	/** The board verified this launch even if its first thread call is still in flight. */
	readonly transferredReviewer?: string;
}
export const turnOf = (t: ReviewThread) => t.posts.findLast(p => p.tag === "review" || p.tag === "fix");
export function progressOf(t: ReviewThread, waits: WaitStatus[]): Progress {
	const last = t.posts.at(-1), turn = turnOf(t);
	if (last?.tag === "blocked" || last?.tag === "done") return { phase: "closed", next: "none", reason: `${last.tag} by ${last.from} at #${last.n}`, waits: [] };
	const live = t.seen.reviewer || t.transferredReviewer || t.gate.launch?.state === "running";
	const phase = live ? "running" : turn?.tag === "review" ? "awaiting launch" : "not requested";
	if (phase === "awaiting launch") return { phase, next: "main", reason: t.gate.launch?.state === "claimed" ? "reviewer launch unconfirmed; reconcile the recorded start and child registry before retrying" : `launch the reviewer for #${turn!.n}`, waits };
	if (turn?.tag === "review") return { phase, next: "reviewer", reason: `review #${turn.n} and post fix or done`, waits };
	return { phase, next: "worker", reason: turn ? `repair #${turn.n}, verify and post review` : "finish verification and post review", waits };
}

export function progressLine(thread: string, p: Progress): string {
	const waiting = p.waits.map(w => `${w.as} waiting for a post (${Math.floor(w.elapsedMs / 1000)}s)`).join(", ");
	return `${thread}: reviewer ${p.phase}; ${waiting || (p.phase === "closed" ? "no wait" : "no live thread wait; other activity unknown")}; next: ${p.next} — ${p.reason}.`;
}

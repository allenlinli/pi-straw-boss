import { progressOf, turnOf, type ReviewThread } from "../review/progress.ts";
import type { Reply } from "./socket.ts";
import type { Member, ThreadsDeps } from "./threads.ts";

export interface Waiter {
	as: Member; since: number; call: string; began: number; until: number;
	done(reply: Reply): void;
}
export interface WaitQuery { thread: unknown; since?: unknown; call?: unknown; signal?: AbortSignal; preview?: boolean; elapsedMs?: unknown }
interface HeldThread extends ReviewThread { waits: Set<Waiter> }
export function reviewWaits<T extends HeldThread>(d: ThreadsDeps, holdMs: number, save: (t: T) => void, alert: (t: T) => void) {
	const status = (t: T) => progressOf(t, [...t.waits].filter(w => w.until > d.now()).map(w => ({ as: w.as, elapsedMs: Math.max(0, d.now() - w.began) })));
	const expire = (t: T, w: Waiter) => {
		const progress = status(t);
		progress.waits = [...progress.waits.filter(other => other.as !== w.as), { as: w.as, elapsedMs: Math.max(0, d.now() - w.began) }];
		w.done({ ok: true, state: "unchanged", thread: t.id, posts: [], since: Math.max(w.since, t.posts.length), progress });
	};
	const guide = (t: T, w: Waiter) => {
		const turn = turnOf(t)?.n ?? 0, prev = t.gate.invalid, p = status(t);
		const guidance = `Your turn: ${p.reason}. Wait for a pending check through its own completion signal, not thread_wait. A thread event is not a test result.`;
		w.done({ ok: true, state: "guide", thread: t.id, since: w.since, posts: [], guidance, progress: p });
		if (!prev || prev.turn !== turn) t.gate.invalid = { turn, first: w.call };
		else if (prev.first !== w.call && !prev.repeated) prev.repeated = true;
		else return;
		save(t);
		alert(t);
	};
	return {
		status,
		hold(t: T, as: Member, since: number, q: WaitQuery): Promise<Reply> {
			if (q.signal?.aborted) return Promise.resolve({ ok: false, error: "disconnected" });
			for (const w of [...t.waits]) if (w.until <= d.now()) expire(t, w);
			const call = typeof q.call === "string" && q.call.length <= 256 ? q.call : "legacy";
			const elapsed = typeof q.elapsedMs === "number" && Number.isFinite(q.elapsedMs) ? Math.max(0, Math.min(3_000_000, q.elapsedMs)) : 0;
			if (q.preview && !(as === "worker" && !t.posts.some(p => p.tag === "review"))) {
				const progress = status(t);
				progress.waits.push({ as, elapsedMs: elapsed });
				return Promise.resolve({ ok: true, state: "progress", progress });
			}
			return new Promise<Reply>(resolve => {
				let cancel = () => {};
				const abort = () => w.done({ ok: false, error: "disconnected" });
				const w: Waiter = { as, since, call, began: d.now() - elapsed, until: d.now() + holdMs, done(reply) {
					if (!t.waits.delete(w)) return;
					q.signal?.removeEventListener("abort", abort);
					cancel(); resolve(reply);
				} };
				t.waits.add(w);
				q.signal?.addEventListener("abort", abort, { once: true });
				cancel = d.timer(holdMs, () => expire(t, w));
				if (as === "worker" && !t.posts.some(p => p.tag === "review")) return guide(t, w);
				// Only connected socket holds count. An activity file, command or queue ticket is not a wait.
				if (![...t.waits].some(other => other.as !== as)) return;
				const actor = status(t).next;
				for (const other of [...t.waits]) if (other.as === actor) guide(t, other);
			});
		},
	};
}

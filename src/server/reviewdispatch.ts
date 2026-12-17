import { randomUUID } from "node:crypto";
import { moveLaunch } from "../review/flow.ts";
import { progressOf, turnOf, type ReviewThread } from "../review/progress.ts";
import { safeName } from "./childtie.ts";
import type { Reply, Request } from "./socket.ts";
import type { ThreadsDeps } from "./threads.ts";
import type { threadBoards } from "./threadboard.ts";
import { deliveryId } from "./towerseen.ts";

const no = (error: string): Reply => ({ ok: false, error });
const id = (t: ReviewThread) => JSON.stringify([t.owner, t.id, t.created, t.reviewer]);
/** A revision, not a bearer credential. Neither a brief nor a received notification is an authority. */
export function reviewOf(t: ReviewThread): string | undefined {
	const turn = turnOf(t);
	return turn?.tag === "review" && progressOf(t, []).phase === "awaiting launch" ? `${t.id}#${turn.n}-${deliveryId(id(t), String(turn.n))}` : undefined;
}

export function reviewDispatch<T extends ReviewThread>(d: ThreadsDeps, all: Map<string, T>, save: (t: T) => void, check: (t: T) => void, close: (t: T, reason: string) => void, boards: ReturnType<typeof threadBoards>) {
	const sending = new Set<string>(), told = new WeakMap<T, { key: string; at: number; reminded: boolean }>();
	const epoch = new WeakMap<T, string>();
	let stopped = false;
	const send = (t: T, key: string, text: string, done: () => void) => {
		const owner = boards.controller(t);
		if (stopped || !d.notify || !owner || sending.has(key)) return;
		const current = () => !stopped && owner === boards.controller(t);
		sending.add(key);
		void d.notify(owner, text, key, current).then(ok => { if (ok && current()) done(); })
			.catch(error => d.log?.("thread-notice-failed", { thread: t.id, error: String(error) }))
			.finally(() => sending.delete(key));
	};
	function notify(t: T) {
		const p = progressOf(t, []);
		if (p.phase === "closed") return;
		const invalid = t.gate.invalid, turn = turnOf(t)?.n ?? 0;
		if (invalid?.turn === turn && invalid.repeated && !invalid.sent) {
			const key = deliveryId(id(t), `wait:${turn}`);
			send(t, key, `${t.id}: ${p.next} repeatedly called thread_wait on its own turn. Next: ${p.next} — ${p.reason}. The thread remains open.`, () => {
				invalid.sent = true;
				save(t);
			});
		}
		const review = reviewOf(t);
		if (!review) return;
		const launch = t.gate.launch, uncertain = launch?.state === "claimed";
		if (uncertain && d.now() - launch.at < 60_000) return;
		const key = deliveryId(id(t), `${boards.controller(t)}:${epoch.get(t) ?? ""}:${uncertain ? `unconfirmed:${launch.claim}` : review}`);
		const last = told.get(t), reminded = last?.key === key;
		if (reminded && (uncertain || last.reminded || d.now() - last.at < 60_000)) return;
		const text = uncertain ? `${t.id}: ${p.reason}. Check board_read {thread:"${t.id}"}; do not start a replacement.` :
			`${t.id}: ${t.worker} requested review at #${turn}. Read board_read {thread:"${t.id}"}. If still current, include "Thread: ${t.id}" on its own line in the brief and call subagent with name "${t.reviewer}", review "${review}" and the planned review role (agent "reader" for prose, "reviewer" for code). No further user confirmation is needed.`;
		// A receipt only settles delivery. Give an unclaimed review one reminder; an owner restart gets a fresh notice.
		send(t, reminded ? deliveryId(key, "pending") : key, reminded ? `Still awaiting launch. ${text}` : text, () => {
			if (reviewOf(t) === review && told.get(t) === last) told.set(t, { key, at: d.now(), reminded });
		});
	}
	function launch(owner: string, q: Request): Reply {
		if (!boards.allowed(owner, q.boardKey)) return no("this main does not control the review board");
		const mine = [...all.values()].filter(t => boards.owns(owner, t) && progressOf(t, []).phase !== "closed");
		if (q.op === "recover") {
			const generation = typeof q.epoch === "string" && q.epoch.length <= 64 ? q.epoch : randomUUID();
			for (const t of mine) {
				epoch.set(t, generation); // Keep this owner's delivery key for a retry on the next sweep.
				try { check(t); notify(t); }
				catch (error) { d.log?.("thread-recover-failed", { thread: t.id, owner: t.owner.slice(0, 8), error: String(error) }); }
			}
			return { ok: true };
		}
		const name = typeof q.name === "string" ? safeName(q.name) : "";
		const t = mine.find(t => t.reviewer === name);
		if (!t) return q.review !== undefined || q.op !== "check" ? no("no open review for this owner and reviewer") : { ok: true, state: "unpaired" };
		check(t);
		const p = progressOf(t, []), review = reviewOf(t), held = t.gate.launch;
		if (p.phase === "closed") return no(`${t.id} is closed`);
		const child = typeof q.child === "string" && /^[A-Za-z0-9_.:@-]{1,128}$/.test(q.child) ? q.child : undefined;
		if (q.op === "validate") {
			return review && held?.state === "claimed" && !held.child && review === q.review && held.review === review && held.claim === q.claim
				? { ok: true } : no("Review launch superseded or no longer authorized");
		}
		if (q.op === "ended") {
			if (!child || (t.transferredReviewer ?? (held && held.state !== "vacant" ? held.child : undefined)) !== child) return no("not the registered child");
			close(t, `the reviewer ${t.reviewer} ended without a close`);
			return { ok: true };
		}
		if (q.op === "started" || q.op === "uncertain" || q.op === "release") {
			if (held?.state !== "claimed" || held.review !== q.review || held.claim !== q.claim) return no("stale launch claim");
			const claim = held.claim;
			const event = q.op === "release" ? { kind: "release" as const, claim } : child && { kind: q.op, child, claim } as const;
			if (!event || !moveLaunch(t.gate, event, () => save(t))) return no("launch outcome not confirmed");
			if (q.op === "release" && review !== held.review) notify(t); // A newer post arrived while the host prepared the old launch.
			return { ok: true };
		}
		if (q.op !== "check" && q.op !== "claim") return no("unknown launch operation");
		if (p.phase === "running" || held?.state === "claimed") return no(`${t.id}: reviewer already ${p.phase === "running" ? "running" : "claimed"}; ${p.reason}`);
		if (!review && q.review === undefined) return { ok: true, state: "deferred", reason: `${t.id}: reviewer deferred; next: ${p.next} — ${p.reason}.`, progress: p };
		if (!review || review !== q.review) return no(`${t.id}: missing or stale review revision. Read board_read {thread:"${t.id}"} before launching.`);
		if (q.op === "check") return { ok: true, state: "eligible" };
		const claim = randomUUID();
		if (!moveLaunch(t.gate, { kind: "claim", claim, review, at: d.now() }, () => save(t))) return no("launch already claimed");
		return { ok: true, claim, thread: t.id };
	}
	return { notify, launch, stop() { stopped = true; } };
}

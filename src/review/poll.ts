import { createHash } from "node:crypto";
import { holdPoll, WAIT_MAX_MS, type HoldPollDeps, type Trouble } from "../holdpoll.ts";
import { progressLine, type Progress } from "./progress.ts";
import type { Reply } from "../server/socket.ts";

interface Poll {
	id: string; thread: string; since: number; signal?: AbortSignal; waitMs?: number;
	tie: { session?: string; child?: string; activityFile?: string };
	pending(): boolean;
	ready(): boolean;
	update(text: string, data: Record<string, unknown>): void;
}

/** One pi tool call spans several socket connections. Only a live hold, never this preview, participates in a cycle. */
export function reviewPoll(d: HoldPollDeps, o: Poll) {
	const { thread, tie } = o, start = d.now();
	const call = createHash("sha256").update(JSON.stringify([tie.child, o.id])).digest("hex");
	let progress: Progress | undefined, first = true, polls = 0;
	const update = (trouble?: Trouble) => {
		const elapsedMs = Math.max(0, d.now() - start);
		const text = progress && !trouble ? progressLine(thread, progress) : `${thread}: thread activity unknown${trouble ? ` (server ${trouble.server})` : ""}.`;
		o.update(`${text} Waiting ${Math.floor(elapsedMs / 1000)}s.`, { state: "unchanged", thread, polls, elapsedMs, ...(!trouble && { progress }), ...trouble });
	};
	const request = (since: number) => ({ cmd: "thread-wait", ...tie, thread, since, call, elapsedMs: d.now() - start });
	const remember = (reply?: Reply) => {
		if (reply?.progress) progress = reply.progress as Progress;
		return reply;
	};
	return holdPoll<number>({ ...d, async call(q, timeout, signal) {
		if (first) {
			first = false;
			const peek = remember(await d.call({ ...q, preview: true }, timeout, signal));
			if (peek?.state !== "progress" || !peek.ok || signal?.aborted) return peek;
			update();
			if (o.ready()) return peek;
			timeout -= d.now() - start;
			if (timeout <= 0) return;
		}
		return remember(await d.call(q, timeout, signal));
	} }, {
		request, cursor: o.since, signal: o.signal, pending: o.pending, ready: o.ready,
		ends: reply => reply.state === "posts" || reply.state === "closed" || reply.state === "guide",
		next: (reply, since) => typeof reply.since === "number" ? reply.since : since,
		fatal: error => !/^unknown command|still starting|is stopping|ask again/.test(error),
		waitMs: o.waitMs ?? WAIT_MAX_MS,
		onUpdate(n, trouble) { polls = n; update(trouble); },
	});
}

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEventBus, type ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { HoldPollDeps } from "../src/holdpoll.ts";
import { createThreads, HOLD_MS, type Member, type Tag } from "../src/server/threads.ts";
import { registerThreadTools } from "../src/threadtools.ts";
import { fakeClock } from "./fake-clock.ts";
import { fakePi } from "./host-fake.ts";

// The real thread server and its timers on the child's clock. No socket, Herdr or detached sb server.
export const thread = "T1";
const owner = "owner";
interface Result { content: { text: string }[]; details: Record<string, unknown> }
export const text = (r: Result) => r.content[0]!.text;
export const tie = (as: Member) => ({ parent: owner, child: as, name: as, activityFile: `/${as}` });
export function pair() {
	const clock = fakeClock(1_700_000_000_000), dir = mkdtempSync(join(tmpdir(), "review-")), notices: string[] = [], ledger: unknown[] = [];
	const t = createThreads({ dir, now: clock.now, ended: () => false,
		timer(ms, fn) {
			let live = true;
			clock.at(clock.elapsed() + ms, () => { if (live) fn(); });
			return () => { live = false; };
		},
		async notify(_owner, message) { notices.push(message); return true; }, note: e => ledger.push(e),
	});
	assert.ok(t.pair({ owner, worker: "worker", reviewer: "reviewer" }).ok);
	for (const as of ["worker", "reviewer"] as const) assert.ok(t.member(tie(as)).member);
	const post = (as: Member, tag: Tag) => t.post(tie(as), { thread, tag, to: [as === "worker" ? "reviewer" : "worker"], text: tag });
	const read = () => t.read(owner, thread);
	async function child(as: Member, options: { provider?: (pi: ExtensionAPI) => void; waitMs?: number; call?: HoldPollDeps["call"] } = {}) {
		const f = fakePi("paired"), events = createEventBus(), calls: Record<string, unknown>[] = [];
		let busy = false, pending = false, next = 0;
		const ctx = Object.assign(f.ctx, { isIdle: () => !busy, hasPendingMessages: () => pending });
		ctx.sessionManager.getSessionId = () => dir.split(/[\\/]/).at(-1)!;
		Object.assign(f.pi, { events });
		options.provider?.(f.pi);
		const hooks = { duringHold: async () => {}, duringPreview: () => {}, sleep: clock.sleep };
		registerThreadTools(f.pi, { PI_SUBAGENT_SESSION: dir, PI_SUBAGENT_ID: as, PI_SUBAGENT_ACTIVITY_FILE: tie(as).activityFile }, {
			now: clock.now, sleep: ms => hooks.sleep(ms), waitMs: options.waitMs,
			async call(q, timeout, signal) {
				if (q.cmd === "thread-member") return t.member(tie(as));
				assert.equal(q.cmd, "thread-wait");
				calls.push(q);
				if (options.call) return options.call(q, timeout, signal);
				const deadline = new AbortController();
				const result = t.wait(tie(as), { thread, ...q, signal: signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal });
				if (q.preview) hooks.duringPreview();
				else {
					let holding = true;
					void result.then(() => { holding = false; });
					await hooks.duringHold();
					if (!holding) return result;
					clock.advance(Math.min(timeout, HOLD_MS));
					if (timeout < HOLD_MS) { deadline.abort(); return; }
				}
				return result;
			},
		});
		const start = async () => { busy = true; await f.emit("before_agent_start"); await f.emit("agent_start"); };
		const settle = async () => { busy = false; await f.emit("agent_end"); await f.emit("agent_settled"); };
		await f.emit("session_start"); await start();
		const run = (name: string, args: object, signal?: AbortSignal) => f.tools.find(r => r.name === name)!.tool!.execute(String(++next), args, signal, undefined, ctx) as Promise<Result>;
		const emit = (kind: string, monitorId = "1", extra: object = {}) => events.emit(`monitor:${kind}`, { monitorId, ...extra });
		return { ...f, emitMonitor: emit, events, calls, hooks, start, settle, run, setPending: (value: boolean) => { pending = value; },
			wait: (signal?: AbortSignal) => run("thread_wait", { thread }, signal),
			finish: (id = "1") => emit("finished", id, { status: "completed", exitCode: 0 }),
		};
	}
	return { t, clock, post, read, child, notices, ledger };
}

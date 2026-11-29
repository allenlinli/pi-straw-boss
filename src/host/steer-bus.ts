import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { REGISTER } from "../state.ts";
import { readJson, take, writeAtomic } from "./nudge.ts";

// The ordinary intercom outbox can redirect a disconnected target and its `sent` is not an injection receipt. Use its extension bus instead.
// Only an opaque request id goes over the broker. The addressed run alone consumes the one-shot letter beside its Maestro activity file;
// its receipt echoes a second, private nonce from the letter. Names, panes, intercom aliases and session files reused by a resume are never addresses.
const RUN = /^[a-z0-9-]{1,48}$/;
const WAIT = 10_000, UUID = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;
interface Channel {
	snapshot(): { connected: boolean; supported: boolean; owner?: { sessionId: string } };
	publish(payload: object, options: { audience: "owner" | "capable" }): void;
	unregister?(): void;
}
interface Event { type: string; fromSessionId?: string; payload?: { id?: string; receipt?: string; status?: string } }
interface Letter { receipt: string; until: number; message: string; session: string }
export type Status = "delivered" | "expired" | "unconfirmed";
const mailDir = (activity: string) => join(dirname(dirname(activity)), "subagent-steers");
const letterPath = (dir: string, run: string, id: string) => join(dir, `${run}.${id}.req`);
const namespace = (run: string) => `sb.steer.${run}`;

// 0.18.1 cannot unregister a namespace. Keep its handle, not the previous request's callbacks or letter.
export function steerSender(pi: ExtensionAPI) {
	const channels = new Map<string, { ch: Channel; listeners: Set<(e: Event) => void> }>();
	return (run: { id: string; activityFile: string; sessionFile: string }, message: string, signal?: AbortSignal) => {
		if (!RUN.test(run.id) || signal?.aborted) return Promise.resolve("unconfirmed" as const);
		let slot = channels.get(run.id);
		if (!slot) {
			const listeners = new Set<(e: Event) => void>();
			pi.events.emit(REGISTER, { namespace: namespace(run.id), ownerEligible: false, onReady: (ch: Channel) => { if (typeof ch?.snapshot === "function" && typeof ch.publish === "function") channels.set(run.id, { ch, listeners }); }, onEvent: (event: Event) => { for (const f of listeners) f(event); } });
			slot = channels.get(run.id);
		}
		if (!slot) return Promise.resolve("unsupported" as const);
		const { ch, listeners } = slot;
		return sendSteer(ch, listeners, run, message, signal).finally(() => {
			if (!listeners.size && ch.unregister && channels.get(run.id) === slot) { channels.delete(run.id); ch.unregister(); }
		});
	};
}

function sendSteer(ch: Channel, listeners: Set<(e: Event) => void>, run: { id: string; activityFile: string; sessionFile: string }, message: string, signal?: AbortSignal): Promise<Status | "unsupported"> {
	const dir = mailDir(run.activityFile), id = randomUUID(), receipt = randomUUID(), path = letterPath(dir, run.id, id);
	return new Promise(resolveStatus => {
		let requested = false, done = false;
		const finish = (status: Status | "unsupported") => {
			if (done) return;
			done = true; clearTimeout(timer); signal?.removeEventListener("abort", abort); listeners.delete(handle); take(path); resolveStatus(status);
		};
		const abort = () => finish("unconfirmed"), until = Date.now() + WAIT, timer = setTimeout(abort, WAIT);
		const offer = () => {
			const snap = ch.snapshot();
			if (!requested && snap.connected && !snap.supported) return finish("unsupported");
			if (!done && !requested && snap.connected && snap.supported && snap.owner) {
				requested = true;
				try {
					mkdirSync(dir, { recursive: true, mode: 0o700 });
					writeFileSync(path, JSON.stringify({ receipt, message, session: run.sessionFile, until } satisfies Letter), { flag: "wx", mode: 0o600 });
					ch.publish({ id }, { audience: "owner" });
				} catch { abort(); }
			}
		};
		const handle = (e: Event) => {
			if (e.type !== "message") return offer();
			const p = e.payload;
			if (p?.id === id && p.receipt === receipt && (p.status === "delivered" || p.status === "expired")) finish(p.status);
		};
		signal?.addEventListener("abort", abort, { once: true });
		listeners.add(handle);
		try { offer(); } catch { abort(); }
	});
}

export function steerInbox(pi: ExtensionAPI, env = process.env): void {
	const run = env.PI_SUBAGENT_ID, file = env.PI_SUBAGENT_SESSION, activity = env.PI_SUBAGENT_ACTIVITY_FILE;
	if (!run || !RUN.test(run) || !file || !activity || env.PI_SUBAGENT_PERSISTENT === "1") return;
	const dir = mailDir(activity);
	let ch: Channel | undefined;
	const pending = new Map<string, { receipt: string; timer: ReturnType<typeof setTimeout> }>();
	const reply = (id: string, receipt: string, status: Status) => { try { ch?.publish({ id, receipt, status }, { audience: "capable" }); } catch { /* parent reports unconfirmed */ } };
	pi.on("session_start", (_event, ctx) => {
		const here = ctx.sessionManager.getSessionFile();
		if (!here || resolve(here) !== resolve(file)) return;
		pi.events.emit(REGISTER, { namespace: namespace(run), ownerEligible: true, onReady: (c: Channel) => { ch = c; }, onEvent: (e: Event) => {
			const id = e.payload?.id;
			if (e.type !== "message" || !id || !UUID.test(id) || e.payload?.receipt || !ch) return;
			const path = letterPath(dir, run, id), letter = readJson<Letter>(path);
			if (!letter || !take(path) || letter.session !== file || typeof letter.message !== "string" || !UUID.test(letter.receipt)) return;
			if (!Number.isFinite(letter.until) || Date.now() >= letter.until || resolve(ctx.sessionManager.getSessionFile() ?? "") !== resolve(file)) return reply(id, letter.receipt, "expired");
			const timer = setTimeout(() => pending.delete(id), letter.until - Date.now()); timer.unref();
			pending.set(id, { receipt: letter.receipt, timer });
			// Pi chooses atomically: steer if streaming, start a turn otherwise. Neither queuing nor returning from sendMessage proves injection.
			pi.sendMessage({ customType: "subagent_steer", content: letter.message, display: true, details: { run, id } }, { triggerTurn: true, deliverAs: "steer" });
		} });
	});
	pi.on("message_start", ({ message }) => {
		if (message.role !== "custom" || message.customType !== "subagent_steer") return;
		const d = message.details as { run?: string; id?: string } | undefined;
		if (d?.run !== run || !d.id || !UUID.test(d.id)) return;
		// The transcript keeps the full message. The board needs only the latest injection's time, even when the parent already timed out.
		writeAtomic(join(dir, `${run}.json`), { at: Date.now() });
		const p = pending.get(d.id); if (p) { pending.delete(d.id); clearTimeout(p.timer); reply(d.id, p.receipt, "delivered"); }
	});
	pi.on("session_shutdown", () => {
		for (const [id, p] of pending) { clearTimeout(p.timer); reply(id, p.receipt, "expired"); }
		pending.clear(); ch?.unregister?.(); ch = undefined;
	});
}

import { randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { dutyOfAgent } from "../duty.ts";
import type { Ask } from "../host.ts";
import { hostChildren } from "../host/park.ts";
import { RUN_END_EVENT, type RunEnd } from "../host/run-end.ts";
import { describeHost, hostOwnsRuns } from "../host/state.ts";
import { safeName } from "../server/childtie.ts";
import { slotOf } from "../server/record.ts";
import type { Reply } from "../server/socket.ts";
import type { Kit } from "../state.ts";
import { boardKey, inheritedPairs } from "../transfer/board-record.ts";
import type { Gate } from "./flow.ts";
import type { ReviewStart } from "./start.ts";

const EVENT = "straw-boss:review-launch";
interface Attempt { id: string; name: string; resume: boolean; review?: unknown; signal?: AbortSignal; answer?: Promise<Permit | undefined> }
interface Permit { deferred?: Reply; start?: ReviewStart; finish?(outcome: { details?: unknown; failed: boolean }): Promise<void> }
interface Reservation { id: string; created: number; owner: string; reviewer: string; closed?: number; gate?: Gate }
const NONSTART = "sb-review-nonstart";
function requireActive() {
	if (!hostOwnsRuns()) throw new Error(`Only this main's active sb host can pair and launch a reviewer (${describeHost()}). Check /boss doctor and enable the sb host before pairing.`);
}
const nameOf = (name: unknown, resume: boolean) => (typeof name === "string" && safeName(name)) || (resume ? "resume" : "subagent");

/** Find reserved names and outstanding claims. An on-disk reservation never authorizes a start or a release. */
function reservations(dir: string, owner: string): Reservation[] {
	const folder = join(dir, "threads", owner.slice(0, 8).replace(/[^A-Za-z0-9_-]/g, "_") || "_");
	let files: string[];
	try { files = readdirSync(folder); } catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
	return files.filter(f => /^T\d+\.json$/.test(f)).flatMap(f => {
		const row = JSON.parse(readFileSync(join(folder, f), "utf8")) as Reservation;
		return row.owner === owner && row.closed === undefined ? [row] : [];
	});
}

/** Called by the surface after Pi's admission and the topic gate, immediately before Maestro. */
export function reviewPermit(pi: ExtensionAPI, id: string, name: unknown, resume: boolean, review: unknown, signal?: AbortSignal) {
	const q: Attempt = { id, name: nameOf(name, resume), resume, review, signal };
	pi.events.emit(EVENT, q);
	if (review !== undefined && !q.answer) throw new Error("No owning main can validate this review request");
	return q.answer;
}

export function registerReview(kit: Kit, ask: Ask, remote: () => boolean) {
	const { pi, me, s } = kit, dir = slotOf(kit.guiDir, kit.cfg.env).dir;
	const admitted = new Map<string, { owner: string; name: string; review: unknown; deferred?: Reply }>();
	const known = new Map<string, Set<string>>();
	const open = (owner: string) => {
		const rows = reservations(dir, owner), inherited = inheritedPairs(owner, s.file);
		for (const source of new Set(inherited.map(p => p.owner))) {
			for (const row of reservations(dir, source)) {
				if (inherited.some(p => p.owner === source && p.thread === row.id && p.created === row.created)) rows.push(row);
			}
		}
		return rows;
	};
	const reserved = (name: string) => known.get(me())?.has(name) || open(me()).some(t => t.reviewer === name);
	const requireOwner = (owner: string) => {
		if (owner !== me() || !owner || s.stopped || s.closing || s.isTower || s.remoteOrigin || remote() || !["main", "train"].includes(kit.role() ?? "")) throw new Error("Only the owning main or train can start this reviewer in a local turn");
		requireActive();
	};
	const send = (owner: string, op: string, data: Record<string, unknown> = {}) => ask({ cmd: "thread-launch", owner, boardKey: kit.role() === "main" ? boardKey(owner, s.file, s.at) : undefined, op, ...data }, { start: "never" });
	const live = (name: string) => hostChildren().find(r => safeName(r.name) === name);
	// A failed socket exchange may have delivered the release or lost it. Only replay the exact
	// non-start this host witnessed. The server checks the claim again, including recorded activity.
	const refused = new Set<string>();
	const release = async (owner: string, name: string, review: unknown, claim: string) => {
		if (live(name)) return;
		const reply = await send(owner, "release", { name, review, claim }).catch(() => undefined);
		if (reply?.ok) refused.delete(claim);
	};
	const reconcile = async (owner: string) => {
		requireOwner(owner);
		const rows = open(owner);
		for (const claim of [...refused]) {
			const row = rows.find(({ gate }) => gate?.launch?.state === "claimed" && gate.launch.claim === claim);
			const held = row?.gate?.launch;
			if (!row || held?.state !== "claimed" || held.child) { refused.delete(claim); continue; }
			requireOwner(owner);
			await release(owner, row.reviewer, held.review, claim);
		}
	};
	// An unconfirmed launch hides its revision. Reconcile before the owner reads the board,
	// without relying on a blind launch attempt or a new timer.
	pi.on("before_agent_start", async () => {
		if (refused.size) await reconcile(me()).catch(() => undefined);
	});
	// This handler precedes the session's capacity admission. No reservation, ticket or run is acquired on a deferral.
	pi.on("tool_call", async event => {
		const resume = event.toolName === "subagent_resume";
		if (!resume && event.toolName !== "subagent") return;
		const input = (event.input ?? {}) as { name?: string; review?: unknown; agent?: string }, name = nameOf(input.name, resume), owner = me();
		try {
			if (input.review === undefined && !reserved(name)) return;
			requireOwner(owner);
			if (refused.size) await reconcile(owner);
			const r = await send(owner, "check", { name, review: input.review });
			if (!r.ok) throw new Error(r.error);
			if (r.state === "unpaired") { known.get(owner)?.delete(name); return; }
			if (resume || (dutyOfAgent(input.agent) !== "reviewer" && !(r.state === "deferred" && !input.agent)))
				throw new Error(r.state === "deferred" ? String(r.reason) : "Use the owning main's sb subagent tool with the reviewer role, not a resume or a different host");
			if (live(name)) throw new Error("A reviewer with this name is already in the child registry");
			admitted.set(event.toolCallId, { owner, name, review: input.review, ...(r.state === "deferred" && { deferred: r }) });
		} catch (e) { return { block: true, reason: String((e as Error).message) }; }
	});
	const ended = new Set<string>();
	const prepare = async (q: Attempt): Promise<Permit | undefined> => {
		const a = admitted.get(q.id);
		admitted.delete(q.id);
		if (!a && q.review === undefined && !reserved(q.name)) return;
		if (!a || a.name !== q.name || a.review !== q.review || q.resume) throw new Error("Review launch needs a fresh admission through the owning main");
		requireOwner(a.owner);
		if (a.deferred) return { deferred: a.deferred };
		q.signal?.throwIfAborted();
		const { owner, name, review } = a;
		const r = await send(owner, "claim", { name, review });
		if (!r.ok || typeof r.claim !== "string") throw new Error(r.error ?? "Review claim unconfirmed; check the thread before retrying");
		const claim = r.claim;
		const nonstart = async () => {
			if (live(name)) return;
			if (owner === me()) {
				refused.add(claim);
				try { pi.appendEntry(NONSTART, claim); } catch { /* the live host can still report it */ }
			}
			await release(owner, name, review, claim);
		};
		const report = async (op: string, child: string) => {
			await send(owner, op, { name, review, claim, child }).catch(() => undefined);
		};
		try { requireOwner(owner); q.signal?.throwIfAborted(); }
		catch (error) { await nonstart(); throw error; }
		if (live(name)) throw new Error("Reviewer already in the child registry; reconcile this launch");
		const start: ReviewStart = { async current() {
			const valid = await send(owner, "validate", { name, review, claim });
			requireOwner(owner);
			q.signal?.throwIfAborted();
			if (!valid.ok) throw new Error(valid.error ?? "Review claim not confirmed");
		} };
		return { start, async finish({ details, failed }) {
			start.closed = true; // fence asynchronous fallbacks before recording a non-start
			const result = details as { status?: string; id?: string; error?: string; launchFailure?: unknown } | undefined;
			const child = result?.id || live(name)?.id;
			if (child) {
				await report(!failed && result?.status === "started" && !result.launchFailure ? "started" : "uncertain", child);
				if (ended.delete(child)) await report("ended", child);
				return;
			}
			// A missing acknowledgement alone proves nothing. An explicit error is retryable only
			// before runScript's dispatch boundary and without an acquired or uncertain outcome.
			if (start.dispatched || result?.launchFailure || !(failed || result?.error)) return;
			if (result?.status === undefined || result.status === "error" || result.status === "failed") await nonstart();
		} };
	};
	pi.events.on(EVENT, data => {
		const q = data as Attempt;
		if (q.review !== undefined || admitted.has(q.id) || reserved(q.name)) q.answer = prepare(q);
	});
	pi.events.on(RUN_END_EVENT, data => {
		const run = data as RunEnd;
		if (!run?.id || !run.name || !reserved(safeName(run.name))) return;
		ended.add(run.id);
		void send(me(), "ended", { name: run.name, child: run.id }).catch(() => undefined);
	});
	pi.on("tool_result", e => { admitted.delete(e.toolCallId); });
	let epoch = randomUUID();
	pi.on("session_start", (_event, ctx) => {
		epoch = randomUUID(); admitted.clear(); known.clear(); ended.clear(); refused.clear();
		for (const e of ctx.sessionManager.getEntries()) if (e.type === "custom" && e.customType === NONSTART && typeof e.data === "string") refused.add(e.data);
	});
	pi.on("turn_end", () => admitted.clear());
	return {
		requireActive,
		// At join the intercom identity is established; during session_start it may still be absent.
		recover() {
			const owner = me();
			if (owner && open(owner).length) void send(owner, "recover", { epoch }).catch(() => undefined);
		},
		paired(name: string) {
			const names = known.get(me()) ?? new Set<string>();
			names.add(name); known.set(me(), names);
		},
	};
}

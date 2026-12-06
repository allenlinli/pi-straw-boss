import { createHash, randomBytes } from "node:crypto";
import { homedir } from "node:os";
import { gunzipSync } from "node:zlib";
import { type AskRecord, askLabel, findAsk, loadWire, nextAskN, purgeJobs, readAsk, readAsks, readRun, readRuns, type RunRecord, storeWire, writeAsk, writeIn, writeMeta, writeRun } from "../jobs/ledger.ts";
import type { LinkHolder } from "../link/holder.ts";
import { JOB_CAP, type JobIn, type JobKind, type JobPolicy, type JobRun, type JobSink, type JobWire, jobLine, JOB_LIMITS, NAME, SERVES_EVIDENCE } from "../link/jobwire.ts";
import { JOB_STALE_MS } from "../link/holdjob.ts";
import { restrictLabel } from "../link/text.ts";
import { isTier, type Tier } from "../priority.ts";
import type { Deliver } from "./jobdeliver.ts";

// The sb server's side of the job wire (docs/specs/2026-12-06-straw-link-later.md §0): on the requester, `link_job`'s actions (the `link-job` holder op) and the answers a runner sends back, kept in the
// requester's ledger and told to the session that asked (jobdeliver.ts); on the runner, the holder's sink, which records a `run` that passed the holder's checks (holdjob.ts) and hands it to the handler of
// its kind (jobrun.ts for a job, evidencerun.ts for evidence), and sends what the handler answers later. The minute's `tick` notes a request with no answer after 15 minutes and refuses it locally after 24 hours.

type Answer = { ok: boolean; error?: string; [key: string]: unknown };
export const NO_ANSWER_MS = 15 * 60_000, LIST_WAIT_MS = 8000, LIST_KEEP_MS = 3600_000;
/** The holder's part this module uses. */
export type JobHolder = Pick<LinkHolder, "resolveTeammate" | "attendedOf" | "capsFor" | "sendJob" | "poolTargets" | "deviceId" | "deviceLabel">;
/** What a kind's handler does on the device that runs it: its names, a run that passed the checks (written, queued), a stop, and its look at the queue. */
export interface KindHandler {
	names(): string[];
	admit(rec: RunRecord): JobWire;
	stop(rec: RunRecord, why: "cancelled" | "revoked"): void;
	tick?(): Promise<void>;
}
/** Evidence adds who may ask, and the standing main's decision. */
export interface EvidenceHandler extends KindHandler { requesters(): "team" | string[]; decide(by: string, id: string, ok: boolean, why: string): Promise<Answer> }
export interface JobDeps {
	stateDir: string; now(): number; log(event: string, facts: Record<string, string | number | boolean>): void;
	holder(): JobHolder | undefined;
	/** Whether this computer is attended (no unattended policy). */ attended(): boolean;
	deliver: Pick<Deliver, "deliver">;
	/** The runner's handlers: `job` on a box (jobrun.ts), `evidence` on the device that serves it (evidencerun.ts). Absent: that kind is refused as not declared. */
	handlers?: { job?: KindHandler; evidence?: EvidenceHandler };
}
/** Who calls: the session, its name, and its workspace. */
export interface Caller { session: string; name: string; ws?: string; standing?: boolean }

const MIN = 60_000;
export const took = (ms: number) => (ms < MIN ? `${Math.max(0, Math.round(ms / 1000))}s` : `${Math.floor(ms / MIN)}m${String(Math.round((ms % MIN) / 1000)).padStart(2, "0")}s`);
const tilde = (path: string) => ((home) => (path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path))(homedir());
const clock = (at: number) => ((d) => `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`)(new Date(at));
const ordinal = (n: number) => `${n}${["th", "st", "nd", "rd"][n % 100 >= 11 && n % 100 <= 13 ? 0 : n % 10] ?? "th"}`;
const WAIT_WORDS = { room: "waits for room on the box", approval: "waits for approval", slot: "waits for a slot" } as const;

/** The one line a session reads of a result: `link_job J7 «v3-unit» on box-2 @a1b2c3d4e5f6: fail (exit 1) in 6m12s · <line> · log <path>`, or the evidence form. */
export function resultLine(a: Pick<AskRecord, "kind" | "n" | "sent" | "deviceLabel">, r: NonNullable<AskRecord["result"]>): string {
	const file = r.file ? ` · ${a.kind === "job" ? "log" : "file"} ${tilde(r.file.path)}${r.file.truncated ? ` (cut; the full ${a.kind === "job" ? "log" : "file"} stays on ${a.deviceLabel})` : ""}` : "";
	if (a.kind === "evidence") return `evidence ${askLabel(a)} «${a.sent.name}» from ${a.deviceLabel}: ${r.outcome === "pass" ? "ok" : r.outcome}${r.exit !== undefined && r.outcome !== "pass" ? ` (exit ${r.exit})` : ""}${r.line ? ` · ${r.line}` : ""}${file}`;
	return `link_job ${askLabel(a)} «${a.sent.name}» on ${a.deviceLabel}${r.sha ? ` @${r.sha.slice(0, 12)}` : ""}: ${r.outcome}${r.exit !== undefined ? ` (exit ${r.exit})` : ""} in ${took(r.ms)}${r.line ? ` · ${r.line}` : ""}${file}`;
}
const head = (a: AskRecord) => `${a.kind === "job" ? "link_job" : "evidence"} ${askLabel(a)} «${a.sent.name}» ${a.kind === "job" ? "on" : "from"} ${a.deviceLabel}`;

export function createJobs(d: JobDeps) {
	const listing = new Map<string, { at: number; device: string; done(names: { name: string; kind: JobKind }[]): void }>();
	const listed = new Map<string, { at: number; names: { name: string; kind: JobKind }[] }>();
	let purged = 0;
	const pushState = (a: AskRecord, s: AskRecord["states"][number]) => writeAsk(d.stateDir, { ...a, states: [...a.states, s] });
	const tell = async (a: AskRecord, text: string, quiet = false) => {
		const to = await d.deliver.deliver({ session: a.session, ...(a.ws ? { ws: a.ws } : {}) }, text, { quiet });
		if (!quiet) { const now = readAsk(d.stateDir, a.id); if (now) writeAsk(d.stateDir, { ...now, delivered: to }); }
	};
	/** An answer from a runner for a request of this computer, from the device it went to. */
	const answered = (m: JobIn) => {
		const w = m.message;
		if (w.op === "listed") {
			const p = listing.get(w.id);
			if (p && p.device === m.from) (listing.delete(w.id), listed.set(m.from, { at: d.now(), names: w.names }), p.done(w.names));
			return;
		}
		const a = readAsk(d.stateDir, w.id);
		if (!a || a.device !== m.from) return void d.log("job-answer-dropped", { from: m.from.slice(0, 6), id: w.id.slice(0, 8), op: w.op });
		if (a.result || a.states.some((s) => s.op === "refused" || s.op === "stale")) return; // ended: a second copy says nothing new
		if (w.op === "queued") {
			if (a.states.some((s) => s.op === "queued" && s.wait === w.wait && s.position === w.position)) return;
			pushState(a, { op: "queued", at: d.now(), wait: w.wait, position: w.position });
			return void tell(a, `${head(a)}: queued ${ordinal(w.position)}, ${WAIT_WORDS[w.wait]}.`, true);
		}
		if (w.op === "refused") {
			pushState(a, { op: "refused", at: d.now(), why: w.why });
			return void tell(a, `${head(a)}: refused · ${w.why}`);
		}
		if (w.op !== "result") return;
		let file: NonNullable<AskRecord["result"]>["file"];
		if (w.file) {
			try {
				if (createHash("sha256").update(w.file.gz).digest("hex") !== w.file.sha256) throw new Error("its sha256 does not match");
				const bytes = gunzipSync(w.file.gz, { maxOutputLength: 64 << 20 }), name = a.kind === "job" ? "out" : a.sent.name, ext = a.kind === "job" ? "log" : "txt";
				const path = writeIn(d.stateDir, a.id, name, ext, bytes);
				writeMeta(d.stateDir, a.id, { id: a.id, kind: a.kind, name: a.sent.name, device: a.device, deviceLabel: a.deviceLabel, outcome: w.outcome, ...(w.exit !== undefined ? { exit: w.exit } : {}), ms: w.ms, ...(w.sha ? { sha: w.sha } : {}), bytes: w.file.bytes, truncated: w.file.truncated, at: d.now() });
				file = { path, bytes: bytes.length, truncated: w.file.truncated };
			} catch (error) {
				d.log("job-file-dropped", { id: a.id.slice(0, 8), error: (error as Error).message.slice(0, 120) });
			}
		}
		const result = { outcome: w.outcome, ...(w.exit !== undefined ? { exit: w.exit } : {}), ms: w.ms, ...(w.sha ? { sha: w.sha } : {}), line: w.line, ...(file ? { file } : {}) };
		writeAsk(d.stateDir, { ...a, result, states: [...a.states, { op: "result", at: d.now() }] });
		void tell(a, resultLine(a, result));
	};

	// ---- The runner's side --------------------------------------------------------------------------------------------------------------
	const handler = (kind: JobKind): KindHandler | undefined => d.handlers?.[kind], evidence = () => d.handlers?.evidence;
	/** An answer to a requester, sent once the holder's lock is let go: a requester gone from the team drops it, logged. */
	const send = (rec: RunRecord, m: JobWire) => {
		const holder = d.holder(), fresh = readRun(d.stateDir, rec.id);
		if (fresh) writeRun(d.stateDir, { ...fresh, last: storeWire(m) });
		if (!holder) return void d.log("job-answer-unsent", { id: rec.id.slice(0, 8), op: m.op, why: "no holder" });
		void holder.sendJob(rec.team, rec.from, m).catch((error: Error) => d.log("job-answer-unsent", { id: rec.id.slice(0, 8), op: m.op, why: error.message.slice(0, 120) }));
	};
	const sink: JobSink = {
		policy(): JobPolicy {
			const ev = evidence();
			return {
				jobs: handler("job")?.names() ?? [], ...(ev && ev.names().length ? { evidence: { targets: ev.names(), requesters: ev.requesters() } } : {}),
				open: (from) => ((rs) => ({ open: rs.filter((r) => r.state !== "done" && r.state !== "refused").length, hour: rs.filter((r) => d.now() - r.at < 3600_000).length }))(readRuns(d.stateDir).filter((r) => r.from === from && r.kind === "evidence")),
			};
		},
		known: (from, id) => ((r) => (r && r.from === from && r.last ? loadWire(r.last) : undefined))(readRun(d.stateDir, id)),
		take(m) {
			const w = m.message as Extract<JobWire, { op: "run" }>, h = handler(w.kind);
			if (!h) return { op: "refused", id: w.id, why: `this device runs no ${w.kind}` };
			const { id: _i, op: _o, ...request } = w;
			const rec: RunRecord = { v: 1, id: w.id, kind: w.kind, team: m.team, from: m.from, fromLabel: restrictLabel(m.fromLabel), request, sentAt: m.sentAt, at: d.now(), state: "queued" };
			writeRun(d.stateDir, rec);
			const reply = h.admit(rec), now = readRun(d.stateDir, rec.id);
			if (now) writeRun(d.stateDir, { ...now, last: storeWire(reply) });
			return reply;
		},
		cancel(m) {
			const rec = readRun(d.stateDir, m.message.id);
			if (!rec || rec.from !== m.from || rec.state === "done" || rec.state === "refused") return undefined;
			handler(rec.kind)?.stop(rec, "cancelled");
			return undefined; // the handler answers with the run's end (`refused` or `result: error: cancelled`)
		},
		answered,
		dropped: (team, device, m) => d.log("job-answer-dropped", { team: team.slice(0, 6), device: device.slice(0, 6), op: m.op }),
	};

	// ---- The requester's side -----------------------------------------------------------------------------------------------------------
	/** Sends a request of `kind` to `device` and records it; the answer comes as a line. */
	async function request(c: Caller, kind: JobKind, device: string, run: Omit<JobRun, "kind" | "by" | "tier">, tier: Tier): Promise<Answer> {
		const holder = d.holder();
		if (!holder) return { ok: false, error: "No link holder is running on this computer" };
		const target = holder.resolveTeammate(device);
		if (!target.ok) return target;
		const box = `${restrictLabel(target.label)} (${target.short})`;
		if (!holder.capsFor(target.team, target.id).includes(JOB_CAP)) return { ok: false, error: `${box} takes no link jobs: its fresh caps list no ${JOB_CAP} (an older pi-straw-boss, or not heard from for 2 hours)` };
		if (kind === "evidence" && !holder.capsFor(target.team, target.id).includes(SERVES_EVIDENCE)) return { ok: false, error: `${box} serves no evidence: its caps list no ${SERVES_EVIDENCE}` };
		if (kind === "job") {
			if (holder.attendedOf(target.team, target.id) !== false) return { ok: false, error: `${box} is attended: jobs run on unattended boxes only` };
			const held = holder.poolTargets().find((t) => t.team === target.team && t.device === target.id)?.heldBy;
			if (held && held !== holder.deviceId) return { ok: false, error: `${box} is held by another controller: its capacity is that device's` };
		}
		const id = randomBytes(16).toString("hex"), sent: JobRun = { kind, ...run, why: jobLine(run.why, JOB_LIMITS.why), tier, by: jobLine(c.name, JOB_LIMITS.by) };
		const a: AskRecord = { v: 1, id, n: nextAskN(d.stateDir, kind), kind, session: c.session, sessionName: c.name, ...(c.ws ? { ws: c.ws } : {}), team: target.team, device: target.id, deviceLabel: restrictLabel(target.label), sent, at: d.now(), states: [{ op: "sent", at: d.now() }] };
		writeAsk(d.stateDir, a);
		try {
			await holder.sendJob(target.team, target.id, { op: "run", id, ...sent });
		} catch (error) {
			writeAsk(d.stateDir, { ...a, states: [...a.states, { op: "refused", at: d.now(), why: `not sent: ${(error as Error).message.slice(0, 200)}` }] });
			return { ok: false, error: `Nothing was sent to ${box}: ${(error as Error).message}` };
		}
		d.log("job-sent", { kind, name: sent.name, to: target.short, id: id.slice(0, 8) });
		return { ok: true, id, text: `${askLabel(a)} sent to ${restrictLabel(target.label)} (${target.short}). Its answer comes to you as a line (kind=link_job); link_job status ${askLabel(a)} reads it meanwhile.` };
	}
	/** The names `device` serves, from its answer to `list` (kept an hour). */
	async function list(device: string): Promise<Answer> {
		const holder = d.holder();
		if (!holder) return { ok: false, error: "No link holder is running on this computer" };
		const target = holder.resolveTeammate(device);
		if (!target.ok) return target;
		const id = randomBytes(16).toString("hex"), now = d.now();
		for (const [k, p] of listing) if (now - p.at > LIST_KEEP_MS) listing.delete(k);
		const names = new Promise<{ name: string; kind: JobKind }[]>((done) => listing.set(id, { at: now, device: target.id, done }));
		try { await holder.sendJob(target.team, target.id, { op: "list", id }); } catch (error) { listing.delete(id); return { ok: false, error: (error as Error).message }; }
		const got = await Promise.race([names, new Promise<undefined>((done) => void setTimeout(done, LIST_WAIT_MS))]);
		const label = `${restrictLabel(target.label)} (${target.short})`;
		if (!got) return { ok: true, text: `${label} has not answered yet; ask again in a minute.` };
		return { ok: true, names: got, text: got.length ? `${label} serves: ${got.map((n) => `${n.name} (${n.kind})`).join(", ")}.` : `${label} serves no jobs and no evidence.` };
	}
	const statusText = (a: AskRecord) => {
		const last = a.states.at(-1)!, when = clock(a.at);
		if (a.result) return `${resultLine(a, a.result)}${a.delivered === "logged" ? " (no session was live to tell)" : ""}`;
		if (last.op === "refused" || last.op === "stale") return `${head(a)}: refused · ${last.why ?? ""}`;
		if (last.op === "queued") return `${head(a)}: queued ${ordinal(last.position ?? 1)}, ${WAIT_WORDS[last.wait ?? "slot"]} (sent ${when}).`;
		return `${head(a)}: sent ${when}, no answer yet.`;
	};
	function status(c: Caller, key: unknown): Answer {
		if (typeof key === "string" && key.trim()) {
			const a = findAsk(d.stateDir, key);
			return a ? { ok: true, text: statusText(a), ask: a } : { ok: false, error: `No request ${key} on this computer` };
		}
		const mine = readAsks(d.stateDir).filter((a) => a.session === c.session).sort((x, y) => y.at - x.at).slice(0, 12);
		return { ok: true, text: mine.length ? mine.map(statusText).join("\n") : "You have sent no link jobs from this session." };
	}
	async function cancel(c: Caller, key: unknown): Promise<Answer> {
		const a = typeof key === "string" ? findAsk(d.stateDir, key) : undefined;
		if (!a || a.session !== c.session) return { ok: false, error: `You sent no request ${String(key ?? "")} from this session` };
		if (a.result || a.states.some((s) => s.op === "refused" || s.op === "stale")) return { ok: false, error: `${askLabel(a)} has ended` };
		const holder = d.holder();
		if (!holder) return { ok: false, error: "No link holder is running on this computer" };
		await holder.sendJob(a.team, a.device, { op: "cancel", id: a.id });
		return { ok: true, text: `Asked ${a.deviceLabel} to cancel ${askLabel(a)}; its end comes to you as a line.` };
	}

	return {
		sink,
		/** The `link-job` holder op of a session (linkwaitsops.ts). */
		async op(body: Record<string, unknown>, c: Caller): Promise<Answer> {
			const s = (k: string) => (typeof body[k] === "string" ? (body[k] as string).trim() : "");
			const tier: Tier = isTier(body.tier) ? body.tier : "normal";
			switch (body.action) {
				case "list": return s("device") ? list(s("device")) : { ok: false, error: "list names a device" };
				case "status": return status(c, body.id);
				case "cancel": return cancel(c, body.id);
				case "run": {
					if (!d.attended()) return { ok: false, error: "An unattended device sends no jobs: its controller does" };
					if (!NAME.test(s("job"))) return { ok: false, error: "run names the box's job (link_job list shows its names)" };
					if (!s("why")) return { ok: false, error: "say why (why, one line): the box's log keeps it" };
					return request(c, "job", s("device"), { name: s("job"), ref: s("ref"), why: s("why"), ...(s("ticket") ? { ticket: s("ticket") } : {}) }, tier);
				}
				case "evidence": {
					if (!NAME.test(s("target"))) return { ok: false, error: "evidence names a declared target (link_job list shows them)" };
					if (!s("why")) return { ok: false, error: "say why (why, one line): the approver reads it" };
					const device = s("device") || (await providerOf(s("target")));
					if (!device) return { ok: false, error: `No device serves evidence target ${s("target")}; name it with device, or check link_job list` };
					return request(c, "evidence", device, { name: s("target"), query: String(body.query ?? ""), why: s("why"), ...(s("ticket") ? { ticket: s("ticket") } : {}) }, tier);
				}
				case "approve": case "decline": {
					const ev = evidence();
					if (!ev) return { ok: false, error: "This computer serves no evidence" };
					if (!c.standing) return { ok: false, error: "Only this computer's standing main approves or declines evidence requests" };
					return ev.decide(c.name, s("id"), body.action === "approve", s("why"));
				}
				default: return { ok: false, error: "action is run, evidence, list, status, cancel, approve or decline" };
			}
		},
		/** The requester's look: a request with no answer for 15 minutes gets one note, and one with none in 24 hours is refused here as stale; then each handler's look. */
		async tick(): Promise<void> {
			const now = d.now();
			if (now - purged > 3600_000) { purged = now; try { purgeJobs(d.stateDir, now); } catch (error) { d.log("job-purge-failed", { error: (error as Error).message.slice(0, 160) }); } } // logs and files past 7 days, records past 14
			for (const a of readAsks(d.stateDir)) {
				if (a.result || a.states.some((s) => s.op !== "sent" && s.op !== "note")) continue;
				if (now - a.at > JOB_STALE_MS) { pushState(a, { op: "stale", at: now, why: "no answer from the device in 24 hours" }); await tell(a, `${head(a)}: refused here · no answer from ${a.deviceLabel} in 24 hours`); }
				else if (now - a.at > NO_ANSWER_MS && !a.states.some((s) => s.op === "note")) { pushState(a, { op: "note", at: now }); await tell(a, `${head(a)}: no answer from ${a.deviceLabel} since ${clock(a.at)}; it may be asleep or offline (the relay holds the request).`, true); }
			}
			for (const h of [handler("job"), handler("evidence")]) await h?.tick?.().catch((error: Error) => d.log("job-tick-failed", { error: error.message.slice(0, 160) }));
		},
		send,
	};
	/** The provider of an evidence target: the one device whose fresh caps serve evidence, else the one whose `listed` names it (asked and kept an hour). */
	async function providerOf(target: string): Promise<string | undefined> {
		const holder = d.holder();
		if (!holder) return undefined;
		const serving = holder.poolTargets().filter((t) => holder.capsFor(t.team, t.device).includes(SERVES_EVIDENCE));
		if (serving.length === 1) return serving[0]!.device;
		const have: string[] = [];
		for (const t of serving) {
			const cached = listed.get(t.device);
			const names = cached && d.now() - cached.at < LIST_KEEP_MS ? cached.names : ((await list(t.device)).names as { name: string; kind: JobKind }[] | undefined) ?? [];
			if (names.some((n) => n.kind === "evidence" && n.name === target)) have.push(t.device);
		}
		return have.length === 1 ? have[0] : undefined;
	}
}
export type Jobs = ReturnType<typeof createJobs>;

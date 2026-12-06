import { CanonError, cutBytes, dec, enc, readStr, str } from "./canon.ts";
import { isTier, type Tier } from "../priority.ts";

// The job wire (docs/specs/2026-12-06-straw-link-later.md §0): a device asks a teammate to run a command the teammate itself declared, a named gate on a box (`job`, A4) or a named query on the device that
// serves evidence (`evidence`, A3). No model is involved: the teammate checks the request, queues it, runs it, and sends back one line with an optional file. A message rides the queued `tower` kind in its
// ninth field, a tagged extension (`[tag, body]`, kinds.ts), so straw-relay needs no new kind and the next add-on takes a tag of its own instead of a tenth field. It goes only to a device whose fresh caps
// list `job.v1`. Pure: the codec, no IO.

export const JOB_CAP = "job.v1";
/** A device that runs evidence queries lists this beside `job.v1` (its config.json `evidence.targets` has an entry). */
export const SERVES_EVIDENCE = "serves:evidence";
/** The extension tag of a job message in the tower's ninth field. */
export const JOB_TAG = "job";
/**
 * The limits: a job or target name, `why`, a refusal, the result line, a ticket, the requester's session name, a query, the result file (gzipped), the names a `listed` holds. The file travels as raw
 * bytes in a fourth field, not as base64: 128 KiB of it, its JSON and the envelope stay under straw-relay's 256 KiB `MaxEnvelope` (internal/server/server.go).
 */
export const JOB_LIMITS = { name: 64, why: 300, refused: 400, line: 200, ticket: 64, by: 40, query: 64 * 1024, file: 128 * 1024, names: 64, fileName: 64 } as const;
export const JOB_KINDS = ["job", "evidence"] as const;
export type JobKind = (typeof JOB_KINDS)[number];
export const OUTCOMES = ["pass", "fail", "timeout", "error"] as const;
export type Outcome = (typeof OUTCOMES)[number];
export const WAITS = ["room", "approval", "slot"] as const;
export type JobWait = (typeof WAITS)[number];
const OPS = ["run", "queued", "refused", "result", "cancel", "list", "listed"] as const;
export type JobOp = (typeof OPS)[number];
/** The result's file: its name, its size before gzip, the sha256 of the gzipped bytes as sent, the gzipped bytes, and whether its head was cut to fit. */
export interface JobFile { name: string; bytes: number; sha256: string; gz: Buffer; truncated: boolean }
export interface JobRun { kind: JobKind; name: string; ref?: string; query?: string; why: string; ticket?: string; tier: Tier; by: string }
export type JobWire = { id: string } & (
	| ({ op: "run" } & JobRun)
	| { op: "queued"; position: number; wait: JobWait }
	| { op: "refused"; why: string }
	| { op: "result"; outcome: Outcome; exit?: number; ms: number; sha?: string; line: string; file?: JobFile }
	| { op: "cancel" | "list" }
	| { op: "listed"; names: { name: string; kind: JobKind }[] });

/** A job message the holder took: its team, its sender with its label and roster flag, the level this device gives it, when it was sent (the envelope's `ts`), and the message. */
export interface JobIn { team: string; from: string; fromLabel: string; fromAttended: boolean; level: string; sentAt: number; message: JobWire }
/**
 * The server's side (server/jobsink.ts), called under the holder's lock. `policy` and `ledger` give what the decision on a `run` (jobadmit.ts `admit`) reads of this device: what it declares and its hold,
 * and what its ledger holds for that request; `take` records a `run` the decision let through; `cancel` and `list` answer the requester; `answered` gets a runner's answer. With it the holder lists
 * `job.v1`, and `serves:evidence` while `policy` says it serves evidence.
 */
export interface JobSink {
	policy(): JobPolicy;
	/** The run this device holds under `id` (its sender and the answer last sent), the jobs queued here, and `from`'s open evidence requests and its requests in the last hour. */
	ledger(from: string, id: string): { existing?: { from: string; last?: JobWire }; queued: number; open: number; hour: number };
	take(m: JobIn): JobWire;
	cancel(m: JobIn): JobWire | undefined;
	answered(m: JobIn): void;
	/** A runner's answer that cannot be sent: the requester is gone from the team. */
	dropped?(team: string, device: string, m: JobWire): void;
}
/** What the decision on a `run` reads of the device that takes it (jobadmit.ts `policyOf` builds it): whether a person is at it, its jobs, its evidence targets and requesters, the controller that holds it. */
export interface JobPolicy { attended: boolean; jobs: string[]; evidence?: { targets: string[]; requesters: "team" | string[] }; heldBy?: string }

const HEX32 = /^[0-9a-f]{32}$/, SHA40 = /^[0-9a-f]{40}$/, HEX64 = /^[0-9a-f]{64}$/;
/** A job or target name: the label charset of a config key. */
export const NAME = /^[A-Za-z0-9._-]{1,64}$/;
export const jobIdOk = (id: unknown): id is string => typeof id === "string" && HEX32.test(id);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** One line: controls and line breaks become spaces, cut to `max` bytes. */
export const jobLine = (v: unknown, max: number) => (typeof v === "string" ? cutBytes(v.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " "), max).trim() : "");
/**
 * A job's `ref`: a 40-hex sha, or a branch name as `git check-ref-format --branch` takes one (no `..`, `@{`, `//`, controls, space, `~^:?*[\`, no leading `-` or `/`, no component that starts with `.` or ends in
 * `.lock`, no trailing `/` or `.`), 200 bytes at most. Nothing else reaches git.
 */
export function refOk(ref: unknown): ref is string {
	if (typeof ref !== "string" || !ref || Buffer.byteLength(ref) > 200) return false;
	if (SHA40.test(ref)) return true;
	if (/[\u0000- \u007f~^:?*[\\]/.test(ref) || ref.includes("..") || ref.includes("@{") || ref.includes("//") || ref === "@") return false;
	if (ref.startsWith("-") || ref.startsWith("/") || ref.endsWith("/") || ref.endsWith(".")) return false;
	return ref.split("/").every((part) => part !== "" && !part.startsWith(".") && !part.endsWith(".lock"));
}

function bodyOf(m: JobWire): Record<string, unknown> {
	switch (m.op) {
		case "run": return { kind: m.kind, name: m.name, ...(m.ref !== undefined ? { ref: m.ref } : {}), ...(m.query !== undefined ? { query: m.query } : {}), why: jobLine(m.why, JOB_LIMITS.why), ...(m.ticket ? { ticket: jobLine(m.ticket, JOB_LIMITS.ticket) } : {}), tier: m.tier, by: jobLine(m.by, JOB_LIMITS.by) };
		case "queued": return { position: m.position, wait: m.wait };
		case "refused": return { why: jobLine(m.why, JOB_LIMITS.refused) };
		case "result": return { outcome: m.outcome, ...(m.exit !== undefined ? { exit: m.exit } : {}), ms: m.ms, ...(m.sha ? { sha: m.sha } : {}), line: jobLine(m.line, JOB_LIMITS.line), ...(m.file ? { file: { name: m.file.name, bytes: m.file.bytes, sha256: m.file.sha256, truncated: m.file.truncated } } : {}) };
		case "listed": return { names: m.names.slice(0, JOB_LIMITS.names) };
		default: return {};
	}
}
/** The checks both ends make of a run: a kind, a name, a ref only for a job and well formed, a query only for evidence and within its limit, a tier. */
function runOf(v: Record<string, unknown>): JobRun {
	const kind = v.kind, name = v.name, tier = v.tier;
	if (!(JOB_KINDS as readonly unknown[]).includes(kind)) throw new CanonError("a run is a job or an evidence request");
	if (typeof name !== "string" || !NAME.test(name)) throw new CanonError("a run names its job or target with letters, digits, dot, dash and underscore, 64 at most");
	if (!isTier(tier)) throw new CanonError("a run's tier is low, normal, high or urgent");
	if (kind === "job" ? v.query !== undefined || !refOk(v.ref) : v.ref !== undefined || typeof v.query !== "string" || !v.query.trim() || Buffer.byteLength(v.query) > JOB_LIMITS.query) throw new CanonError(kind === "job" ? "a job carries a ref (a branch or a 40-hex sha) and no query" : `an evidence request carries a query of at most ${JOB_LIMITS.query} bytes and no ref`);
	return { kind: kind as JobKind, name, ...(kind === "job" ? { ref: v.ref as string } : { query: v.query as string }), why: jobLine(v.why, JOB_LIMITS.why), ...(typeof v.ticket === "string" && v.ticket.trim() ? { ticket: jobLine(v.ticket, JOB_LIMITS.ticket) } : {}), tier, by: jobLine(v.by, JOB_LIMITS.by) };
}
const count = (v: unknown, max: number) => (typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= max ? v : undefined);

/** The extension's body: op, id, the JSON of the op's fields, and for a result with a file the gzipped bytes. Throws RangeError on a message no reader would take. */
export function encodeJob(m: JobWire): Buffer {
	if (!jobIdOk(m.id)) throw new RangeError("a job id is 32 lowercase hex digits");
	if (m.op === "run") runOf(m as unknown as Record<string, unknown>);
	if (m.op === "result" && m.file && (m.file.gz.length > JOB_LIMITS.file || !NAME.test(m.file.name))) throw new RangeError(`a result's file is named by one config-key word and holds at most ${JOB_LIMITS.file} gzipped bytes`);
	return enc(str(m.op), str(m.id), str(JSON.stringify(bodyOf(m))), ...(m.op === "result" && m.file ? [m.file.gz] : []));
}
/** A job message read strictly: an op this build knows, an id, and its op's body; anything else throws CanonError. */
export function decodeJob(b: Uint8Array): JobWire {
	const fields = dec(b);
	if (fields.length !== 3 && fields.length !== 4) throw new CanonError(`a job message has 3 or 4 fields, got ${fields.length}`);
	const [op, id, raw] = fields.slice(0, 3).map((f) => readStr(f)) as [string, string, string], gz = fields[3];
	if (!(OPS as readonly string[]).includes(op)) throw new CanonError("a job op this build does not know");
	if (!jobIdOk(id)) throw new CanonError("a job id is 32 lowercase hex digits");
	if (gz && op !== "result") throw new CanonError("only a result carries a file");
	let v: unknown;
	try { v = JSON.parse(raw); } catch { throw new CanonError("a job message's body is JSON"); }
	if (!isObject(v)) throw new CanonError("a job message's body is an object");
	switch (op as JobOp) {
		case "run": return { id, op: "run", ...runOf(v) };
		case "queued": {
			const position = count(v.position, 10_000);
			if (position === undefined || !(WAITS as readonly unknown[]).includes(v.wait)) throw new CanonError("a queued answer names its place and what it waits for (room, approval, slot)");
			return { id, op: "queued", position, wait: v.wait as JobWait };
		}
		case "refused": return { id, op: "refused", why: jobLine(v.why, JOB_LIMITS.refused) };
		case "result": {
			const ms = count(v.ms, 30 * 24 * 3600_000), exit = v.exit === undefined ? undefined : typeof v.exit === "number" && Number.isSafeInteger(v.exit) && v.exit >= -1 && v.exit <= 255 ? v.exit : NaN;
			if (!(OUTCOMES as readonly unknown[]).includes(v.outcome) || ms === undefined || Number.isNaN(exit)) throw new CanonError("a result names its outcome (pass, fail, timeout, error), its time and its exit code if any");
			if (v.sha !== undefined && (typeof v.sha !== "string" || !SHA40.test(v.sha))) throw new CanonError("a result's sha is 40 hex digits");
			const f = v.file;
			if ((f === undefined) !== (gz === undefined)) throw new CanonError("a result's file and its bytes go together");
			let file: JobFile | undefined;
			if (gz) {
				if (!isObject(f) || typeof f.name !== "string" || !NAME.test(f.name) || count(f.bytes, 1 << 30) === undefined || typeof f.sha256 !== "string" || !HEX64.test(f.sha256) || typeof f.truncated !== "boolean") throw new CanonError("a result's file has a name, its size, its sha256 and whether it was cut");
				if (gz.length > JOB_LIMITS.file) throw new CanonError(`a result's file holds at most ${JOB_LIMITS.file} gzipped bytes`);
				file = { name: f.name, bytes: f.bytes as number, sha256: f.sha256, gz, truncated: f.truncated };
			}
			return { id, op: "result", outcome: v.outcome as Outcome, ...(exit !== undefined ? { exit } : {}), ms, ...(typeof v.sha === "string" ? { sha: v.sha } : {}), line: jobLine(v.line, JOB_LIMITS.line), ...(file ? { file } : {}) };
		}
		case "listed": {
			if (!Array.isArray(v.names)) throw new CanonError("a listed answer lists names");
			return { id, op: "listed", names: v.names.slice(0, JOB_LIMITS.names).flatMap((n) => (isObject(n) && typeof n.name === "string" && NAME.test(n.name) && (JOB_KINDS as readonly unknown[]).includes(n.kind) ? [{ name: n.name, kind: n.kind as JobKind }] : [])) };
		}
		default: return { id, op: op as "cancel" | "list" };
	}
}

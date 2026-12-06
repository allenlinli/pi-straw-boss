import { type ChildProcess, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { resolveExe } from "../exe.mjs";
import { type EvidenceTarget, readEvidence } from "../jobs/config.ts";
import { jobsDir, readRun, readRuns, type RunRecord, runWork, writeRun } from "../jobs/ledger.ts";
import { JOB_LIMITS, type JobWire, type Outcome } from "../link/jobwire.ts";
import { sendSignal } from "../procs/kill.ts";
import { forgetOwned, noteOwned } from "../procs/killguard.ts";
import { blankUser } from "./carmirror.ts";
import type { createApproval } from "./evidenceapprove.ts";
import type { EvidenceHandler } from "./jobsink.ts";

// The device that serves evidence runs an approved query (docs/specs/2026-12-06-straw-link-later.md §2 "Who runs it"): its target's program with no shell and no TTY, stdin the query (or nothing, with the
// query in `query.sql` for `{file}`), in `jobs/run/<id>/`. Stdout goes to `result.txt` up to the target's `maxBytes`, then a marker; the first 4 KiB of stderr is kept. Two run at once and the rest wait;
// they are light, so they take no heavy slot. sb filters no SQL: the target's read-only login is the guard (D4). The result file, with a short header, goes back gzipped; past 128 KiB the head that fits
// goes and the full file stays here 7 days. `jobs/evidence.log` keeps one line per request with no query text and no rows.

export const AT_ONCE = 2, STDERR_KEPT = 4096, KILL_AFTER_MS = 10_000;
const CUT = "\n[sb: cut here at the target's maxBytes; the full output was not kept]\n";
export interface EvidenceDeps {
	stateDir: string; now(): number; log(event: string, facts: Record<string, string | number | boolean>): void;
	/** An answer to the requester (jobops.ts `send`). */ send(rec: RunRecord, m: JobWire): void;
	approval: ReturnType<typeof createApproval>;
	/** Why the requester may no longer have its result (it left the team), or none. */ allowed(rec: RunRecord): string | undefined;
	/** This computer's label, for the header. */ label(): string;
	env?: NodeJS.ProcessEnv;
}
const kb = (n: number) => (n < 1024 ? `${n} B` : `${(n / 1024).toFixed(1)} KB`);

/** The head of `text` whose gzip fits `limit`: the whole when it fits, else a shorter head each try. */
export function fitGzip(text: Buffer, limit: number = JOB_LIMITS.file): { gz: Buffer; kept: number } {
	let kept = text.length, gz = gzipSync(text);
	while (gz.length > limit && kept > 0) { kept = Math.floor(kept * (limit / gz.length) * 0.95); gz = gzipSync(text.subarray(0, kept)); }
	return { gz, kept };
}

export function createEvidence(d: EvidenceDeps): EvidenceHandler & { tick(): Promise<void> } {
	const procs = new Map<string, { child: ChildProcess; timer: ReturnType<typeof setTimeout>; stopped?: "cancelled" | "revoked" | "timeout" }>();
	const save = (rec: RunRecord, change: Partial<RunRecord>) => { const now = readRun(d.stateDir, rec.id) ?? rec, next = { ...now, ...change }; writeRun(d.stateDir, next); return next; };
	const audit = (rec: RunRecord, outcome: string, bytes: number) => {
		const line = { id: rec.id, device: rec.from, session: rec.request.by, target: rec.request.name, query: createHash("sha256").update(rec.request.query ?? "").digest("hex"), approval: rec.approval ? { via: rec.approval.via, by: rec.approval.by } : null, outcome, bytes, at: rec.at, ended: d.now() };
		try { mkdirSync(jobsDir(d.stateDir), { recursive: true, mode: 0o700 }); appendFileSync(join(jobsDir(d.stateDir), "evidence.log"), `${JSON.stringify(line)}\n`, { mode: 0o600 }); } catch (error) { d.log("evidence-audit-failed", { error: (error as Error).message.slice(0, 120) }); }
	};
	const refuse = (rec: RunRecord, why: string) => { save(rec, { state: "refused", endedAt: d.now() }); d.send(rec, { op: "refused", id: rec.id, why }); audit(rec, "refused", 0); };
	const end = (rec: RunRecord, outcome: Outcome, line: string, exit?: number, file?: { body: Buffer; total: number }) => {
		let wire: JobWire = { op: "result", id: rec.id, outcome, ...(exit !== undefined ? { exit } : {}), ms: Math.max(0, d.now() - (rec.startedAt ?? rec.at)), line };
		if (file) { const fit = fitGzip(file.body); wire = { ...wire, file: { name: rec.request.name, bytes: fit.kept, sha256: createHash("sha256").update(fit.gz).digest("hex"), gz: fit.gz, truncated: fit.kept < file.body.length } }; }
		const done = save(rec, { state: "done", endedAt: d.now() });
		const no = d.allowed(done);
		if (no) d.log("evidence-result-dropped", { id: rec.id.slice(0, 8), why: no.slice(0, 120) });
		else d.send(done, wire);
		audit(done, outcome, file?.total ?? 0);
	};
	function run(rec: RunRecord, target: EvidenceTarget): void {
		const dir = runWork(d.stateDir, rec.id), query = rec.request.query ?? "", qfile = join(dir, "query.sql");
		mkdirSync(dir, { recursive: true, mode: 0o700 });
		if (target.stdin === "file") writeFileSync(qfile, query, { mode: 0o600 });
		const args = target.argv.map((a) => a.split("{file}").join(qfile));
		let file: string;
		try { file = resolveExe(args[0]!, { env: d.env ?? process.env }); } catch (error) { save(rec, { startedAt: d.now() }); return end(rec, "error", `the target's program cannot be found: ${(error as Error).message.slice(0, 120)}`); }
		const started = save(rec, { state: "running", startedAt: d.now() });
		const child = spawn(file, args.slice(1), { cwd: dir, stdio: ["pipe", "pipe", "pipe"], detached: process.platform !== "win32", env: d.env ?? process.env });
		noteOwned(child.pid); // a test run's kill guard lets its own children be signalled; a no-op otherwise
		const out: Buffer[] = [];
		let size = 0, cut = false, err = "";
		child.stdout!.on("data", (b: Buffer) => { if (cut) return; if (size + b.length > target.maxBytes) { out.push(b.subarray(0, target.maxBytes - size), Buffer.from(CUT)); size = target.maxBytes; cut = true; } else { out.push(b); size += b.length; } });
		child.stderr!.setEncoding("utf8").on("data", (t: string) => { if (err.length < STDERR_KEPT) err = (err + t).slice(0, STDERR_KEPT); });
		child.stdin!.on("error", () => undefined);
		child.stdin!.end(target.stdin === "query" ? query : "");
		const group = (signal: "SIGTERM" | "SIGKILL") => { try { if (child.pid !== undefined && process.platform !== "win32") sendSignal(-child.pid, signal); else child.kill(signal); } catch { /* gone */ } };
		let late: ReturnType<typeof setTimeout> | undefined;
		const timer = setTimeout(() => { const p = procs.get(rec.id); if (p) p.stopped ??= "timeout"; group("SIGTERM"); (late = setTimeout(() => group("SIGKILL"), KILL_AFTER_MS)).unref(); }, target.timeoutSec * 1000);
		timer.unref();
		procs.set(rec.id, { child, timer });
		const finish = (code: number | null, error?: string) => {
			const p = procs.get(rec.id);
			clearTimeout(timer);
			clearTimeout(late);
			procs.delete(rec.id);
			if (child.pid !== undefined) forgetOwned(child.pid);
			soon(); // a slot is free: the next approved query starts
			const now = readRun(d.stateDir, rec.id) ?? started, body = Buffer.concat(out), stopped = p?.stopped;
			const first = blankUser(err.trim().split("\n")[0] ?? "").slice(0, 160);
			if (stopped === "cancelled" || stopped === "revoked") return end(now, "error", stopped);
			if (stopped === "timeout") return end(now, "timeout", `timed out after ${target.timeoutSec}s${first ? ` · ${first}` : ""}`, code ?? undefined);
			if (error || code === null) return end(now, "error", error ? `could not run: ${error.slice(0, 120)}` : `ended by a signal${first ? ` · ${first}` : ""}`);
			if (code !== 0) return end(now, "fail", first || `exit ${code}`, code);
			const header = [`# evidence «${rec.request.name}»`, `# query sha256: ${createHash("sha256").update(query).digest("hex")}`, `# provider: ${d.label()}`, `# approved by: ${now.approval?.by ?? "?"} (${now.approval?.via ?? "?"})`, `# ran: ${new Date(now.startedAt ?? d.now()).toISOString()}`, `# exit: ${code}`, `# bytes: ${size}${cut ? " (cut at maxBytes)" : ""}`, "", ""].join("\n");
			const result = Buffer.concat([Buffer.from(header), body]);
			writeFileSync(join(dir, "result.txt"), result, { mode: 0o600 });
			const lines = body.toString("utf8").split("\n").filter((l, i, all) => l !== "" || i < all.length - 1).length;
			end(now, "pass", `${lines} lines, ${kb(size)}${cut ? " (cut at maxBytes)" : ""} · approved by ${now.approval?.by ?? "?"}`, 0, { body: result, total: result.length });
		};
		child.once("close", (code) => void (procs.has(rec.id) && finish(code)));
		child.once("error", (error) => { if (procs.has(rec.id)) finish(null, error.message); });
	}
	const targets = () => readEvidence(d.stateDir).targets;
	async function tick(): Promise<void> {
		d.approval.tick();
		const all = readRuns(d.stateDir).filter((r) => r.kind === "evidence");
		for (const rec of all.filter((r) => r.state === "running" && !procs.has(r.id))) end(rec, "error", "the provider's sb server restarted while the query ran");
		for (const rec of all.filter((r) => r.state === "queued" && r.approval).sort((a, b) => a.at - b.at)) {
			if (procs.size >= AT_ONCE) break;
			const no = d.allowed(rec), target = targets().get(rec.request.name);
			if (no) { refuse(rec, no); continue; }
			if (!target) { refuse(rec, "target no longer declared"); continue; }
			run(rec, target);
		}
	}
	const soon = () => setImmediate(() => void tick().catch((error: Error) => d.log("evidence-tick-failed", { error: error.message.slice(0, 160) })));
	return {
		names: () => [...targets().keys()],
		requesters: () => readEvidence(d.stateDir).requesters,
		admit(rec) {
			const target = targets().get(rec.request.name);
			if (!target) return (save(rec, { state: "refused", endedAt: d.now() }), { op: "refused", id: rec.id, why: "target no longer declared" });
			const answer = d.approval.admit(rec, target);
			soon();
			return answer;
		},
		stop(rec, why) {
			const p = procs.get(rec.id);
			if (p) { p.stopped = why; try { if (p.child.pid !== undefined && process.platform !== "win32") sendSignal(-p.child.pid, "SIGTERM"); else p.child.kill("SIGTERM"); } catch { /* gone */ } return; }
			const fresh = readRun(d.stateDir, rec.id);
			if (fresh && (fresh.state === "queued" || fresh.state === "approval")) refuse(fresh, why === "cancelled" ? "cancelled by its sender" : "revoked");
		},
		async decide(by, id, ok, why) { const r = await d.approval.decide(by, id, ok, why); soon(); return r; },
		tick,
	};
}

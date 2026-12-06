import { spawn } from "node:child_process";
import { closeSync, openSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { isTier } from "../priority.ts";
import { endClaim } from "./claim.ts";
import { readRun, runWork } from "./ledger.ts";

// `cli.mjs job exec --id <id>` (docs/specs/2026-12-06-straw-link-later.md §1 "Run"): the detached process a box's runner (server/jobrun.ts) starts for one admitted job. It runs the job's program through
// `cli.mjs heavy run`, so the job waits for a heavy slot like any test run, in the worktree the runner made; it writes the output to `out.log` as it arrives (64 MiB at most, the rest cut with a marker)
// and `exit.json` at the end. A signal to its group is left to `heavy run`, which ends the program's own group; this process then writes what it saw and exits. Exit codes: 0 done, 1 no such job, 2 usage.

export const OUT_MAX = 64 * 1024 * 1024;
const CUT = "\n[sb: out.log is cut here at 64 MiB; the rest of the output was dropped]\n";
/** heavy run's own progress lines on stdout, which a monitor reads and the log does not need. */
const PROGRESS = /^\{"progress":/;

export interface ExecIo { stateDir: string; env: NodeJS.ProcessEnv; err(text: string): void; /** The CLI that runs `heavy run`: this process's own script. */ cli?: string; signals?(leave: (signal: string) => void): void }
export async function runJobExec(argv: string[], io: ExecIo): Promise<number> {
	if (argv[0] !== "exec" || argv[1] !== "--id" || !argv[2] || argv.length !== 3) return (io.err("usage: cli.mjs job exec --id ID   (the box's runner starts it; nobody else does)\n"), 2);
	const rec = readRun(io.stateDir, argv[2]), job = rec?.job;
	if (!rec || !job || !rec.worktree || rec.kind !== "job") return (io.err(`no admitted job ${argv[2].slice(0, 40)}\n`), 1);
	const dir = runWork(io.stateDir, rec.id), log = openSync(join(dir, "out.log"), "a", 0o600);
	let written = 0, cut = false, signalled: string | undefined, carry = "", slotAt: number | undefined;
	const write = (text: string) => {
		if (cut) return;
		const bytes = Buffer.from(text);
		if (written + bytes.length > OUT_MAX) { writeSync(log, bytes.subarray(0, Math.max(0, OUT_MAX - written))); writeSync(log, CUT); cut = true; return; }
		writeSync(log, bytes);
		written += bytes.length;
	};
	(io.signals ?? ((leave) => (["SIGTERM", "SIGINT", "SIGHUP"] as const).forEach((s) => process.on(s, () => leave(s)))))((s) => void (signalled ??= s));
	const tier = isTier(rec.request.tier) ? rec.request.tier : "normal";
	const child = spawn(process.execPath, [io.cli ?? process.argv[1]!, "heavy", "run", "--class", job.class, "--tier", tier, "--session", `job:${rec.id}`, "--name", rec.request.name, "--label", `job ${rec.request.name}`, "--", ...job.argv], { cwd: rec.worktree, stdio: ["ignore", "pipe", "pipe"], env: io.env });
	child.stdout!.setEncoding("utf8").on("data", (chunk: string) => {
		const lines = (carry + chunk).split("\n");
		carry = lines.pop()!;
		for (const line of lines) {
			if (!PROGRESS.test(line)) write(`${line}\n`);
			else if (!slotAt && /"(holds a heavy slot|runs without a heavy slot)"/.test(line)) { slotAt = Date.now(); writeFileSync(join(dir, "slot.json"), `${JSON.stringify({ at: slotAt })}\n`, { mode: 0o600 }); }
		}
	});
	child.stderr!.setEncoding("utf8").on("data", (chunk: string) => write(chunk));
	const ended = await new Promise<{ code: number | null; signal: string | null; error?: string }>((done) => {
		child.once("close", (code, signal) => done({ code, signal }));
		child.once("error", (error) => done({ code: null, signal: null, error: error.message }));
	});
	if (carry && !PROGRESS.test(carry)) write(carry);
	if (ended.error) write(`\n[sb: the job could not start: ${ended.error}]\n`);
	closeSync(log);
	writeFileSync(join(dir, "exit.json"), `${JSON.stringify({ code: ended.code, signal: ended.signal ?? signalled ?? null, at: Date.now(), bytes: written, cut })}\n`, { mode: 0o600 });
	// Its points stop counting now, as a `pool run` script's do at `pool done`: the runner's later end finds the claim finished and leaves it.
	const claim = readRun(io.stateDir, rec.id)?.claim;
	if (claim) endClaim(io.stateDir, claim, Date.now(), rec.sha, (error) => io.err(`the job's pool claim was not finished: ${error}\n`));
	return 0;
}

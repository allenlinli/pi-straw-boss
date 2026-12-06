import { type ChildProcess, spawn } from "node:child_process";
import { sendSignal } from "../procs/kill.ts";
import { forgetOwned, noteOwned } from "../procs/killguard.ts";

// The process of a link job or an evidence query (docs/specs/2026-12-06-straw-link-later.md §1 "Run", §2 "Who runs it"): both runners start theirs here, detached in a group of its own, and signal it
// here. No shell: `file` is an absolute path (process.execPath, or a program exe.mjs `resolveExe` found).

export interface StartSpec { file: string; args: string[]; cwd?: string; env: NodeJS.ProcessEnv; /** Pipes for a query's stdin, stdout and stderr; none for a job, whose `job exec` writes its own log. */ pipes: boolean }

/** Starts `spec` detached (its own group, so a signal reaches what it starts); a test run's kill guard notes it. A job's process is unref'd: the server never waits on it. */
export function startDetached(spec: StartSpec): ChildProcess {
	const file = spec.file;
	const child = spawn(file, spec.args, { ...(spec.cwd ? { cwd: spec.cwd } : {}), detached: process.platform !== "win32", stdio: spec.pipes ? ["pipe", "pipe", "pipe"] : "ignore", env: spec.env });
	noteOwned(child.pid); // a test run's kill guard lets its own children be signalled; a no-op otherwise
	if (child.pid !== undefined) { const pid = child.pid; child.once("exit", () => forgetOwned(pid)); }
	if (!spec.pipes) child.unref();
	return child;
}
/** A signal to the process's group (to the process itself on Windows); one already gone is not an error. */
export function signalGroup(pid: number, signal: "SIGTERM" | "SIGKILL"): void {
	try { sendSignal(process.platform === "win32" ? pid : -pid, signal); } catch { /* gone */ }
}

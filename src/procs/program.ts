import { type ChildProcess, spawn } from "node:child_process";
import { constants } from "node:os";
import type { Writable } from "node:stream";
import { resolveExe } from "../exe.mjs";
import { noteOwned } from "./killguard.ts";

// The program a wrapper runs for its caller (`heavy run`, server/heavycli.ts; `turn run`, server/turncli.ts): found through exe.mjs, with the wrapper's own stdio, in a process group of its own where there
// are groups, so the wrapper can end all of it.
// A turn on a resource line must not pass on while its program runs, so there the program is gated and guarded. Gated: a shell in the program's place waits for a word on fd 3 and then becomes the program,
// which gives the caller the pid to write down first; a wrapper that dies before it says the word closes the pipe, and nothing starts. Guarded: a second shell, outside the group, waits on the wrapper's pipe
// and ends the group when the wrapper is killed, as pi's bash tool does at Escape or a timeout (SIGKILL to the wrapper's own group, which the program is not in).

export interface Exit { code: number | null; signal: NodeJS.Signals | null; error?: Error }
export interface Program {
	child: ChildProcess; pid: number; /** It leads a process group of its own. */ group: boolean; exited: Promise<Exit>;
	/** Lets a gated program start. */ go(): void; /** Leaves a gated program unstarted: its shell ends. */ drop(): void;
}
export interface ProgramIo { cwd: string; env: NodeJS.ProcessEnv; platform?: NodeJS.Platform | undefined; err(text: string): void; /** The program waits for `go` (not on Windows, which has no `sh`). */ gate?: boolean }

const SH = "/bin/sh"; // a literal absolute path: both run only where there are process groups
const GATE = 'read -r go <&3 || exit 143; exec 3<&-; [ -e "$1" ] || { echo "$1 was not found" >&2; exit 127; }; exec "$@"'; // the sh of macOS says 126 for a file that is not there
const GUARD = 'read -r ended && exit 0; kill -s TERM -- "-$1" 2>/dev/null || exit 0; for i in 1 2 3 4 5 6 7 8; do sleep 0.5; kill -s 0 -- "-$1" 2>/dev/null || exit 0; done; kill -s KILL -- "-$1" 2>/dev/null';

/** The exit code a wrapper leaves with for its program's end: its own, or 128 and the signal. */
export const codeOf = (e: Exit) => e.code ?? 128 + (e.signal ? constants.signals[e.signal] : 0);

/** Starts `program`; or the wrapper's exit code when it did not start: 127 for a program that is not found, 1 for another failure, said on `err`. The caller forgets the pid (`forgetOwned`) once it ended. */
export async function startProgram(program: readonly string[], io: ProgramIo): Promise<Program | number> {
	let file: string;
	try {
		file = resolveExe(program[0]!, { env: io.env });
	} catch (error) {
		io.err(`${(error as Error).message}\n`);
		return 127;
	}
	const group = (io.platform ?? process.platform) !== "win32";
	const gated = Boolean(io.gate) && group, args = program.slice(1), options = { cwd: io.cwd, detached: group, env: io.env };
	const child = gated ? spawn(SH, ["-c", GATE, "sh", file, ...args], { ...options, stdio: ["inherit", "inherit", "inherit", "pipe"] }) : spawn(file, args, { ...options, stdio: "inherit" });
	const word = gated ? (child.stdio[3] as Writable) : undefined;
	word?.on("error", () => { /* its shell is gone: `exited` tells */ });
	const exited = new Promise<Exit>((done) => {
		child.once("exit", (code, signal) => done({ code, signal }));
		child.once("error", (error) => done({ code: null, signal: null, error }));
	});
	if (child.pid === undefined) {
		io.err(`could not start ${program[0]}: ${(await exited).error?.message ?? "no process"}\n`);
		return 1;
	}
	noteOwned(child.pid);
	return { child, pid: child.pid, group, exited, go: () => void word?.end("go\n"), drop: () => void word?.destroy() };
}

/** Starts the guard of the group `pgid`: when this process dies, it ends the group (SIGTERM, then SIGKILL after 4 s). Call the function it returns once the group is gone. */
export function guardGroup(pgid: number): () => void {
	const guard = spawn(SH, ["-c", GUARD, "sh", String(pgid)], { cwd: "/", detached: true, stdio: ["pipe", "ignore", "ignore"] });
	guard.on("error", () => { /* no guard: the line still holds the turn until the group is gone */ });
	guard.stdin.on("error", () => { /* it is gone */ });
	guard.unref();
	return () => void guard.stdin.end("ended\n");
}

import { type ChildProcess, spawn } from "node:child_process";
import { constants } from "node:os";
import { resolveExe } from "../exe.mjs";
import { noteOwned } from "./killguard.ts";

// The program a wrapper runs for its caller (`heavy run`, server/heavycli.ts; `turn run`, server/turncli.ts): found through exe.mjs, with the wrapper's own stdio, in a process group of its own where there
// are groups, so the wrapper can end all of it.

export interface Exit { code: number | null; signal: NodeJS.Signals | null; error?: Error }
export interface Program { child: ChildProcess; pid: number; /** It leads a process group of its own. */ group: boolean; exited: Promise<Exit> }
export interface ProgramIo { cwd: string; env: NodeJS.ProcessEnv; platform?: NodeJS.Platform | undefined; err(text: string): void }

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
	const child = spawn(file, program.slice(1), { cwd: io.cwd, stdio: "inherit", detached: group, env: io.env });
	const exited = new Promise<Exit>((done) => {
		child.once("exit", (code, signal) => done({ code, signal }));
		child.once("error", (error) => done({ code: null, signal: null, error }));
	});
	if (child.pid === undefined) {
		io.err(`could not start ${program[0]}: ${(await exited).error?.message ?? "no process"}\n`);
		return 1;
	}
	noteOwned(child.pid);
	return { child, pid: child.pid, group, exited };
}

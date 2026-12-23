import fs from "node:fs";
import fsp from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";

// Counts the file calls of a piece of work, by path: every function of node:fs and node:fs/promises that opens, lists, looks at, writes or removes a path. Used by the archive's test (train-archive-calls.test.ts) and by scripts/bench-trains.ts.

const SYNC = ["openSync", "readFileSync", "readdirSync", "lstatSync", "statSync", "existsSync", "accessSync", "realpathSync", "writeFileSync", "appendFileSync", "renameSync", "rmSync", "unlinkSync", "mkdirSync", "rmdirSync", "opendirSync", "createReadStream"] as const;
const ASYNC = ["open", "readFile", "readdir", "lstat", "stat", "access", "realpath", "writeFile", "appendFile", "rename", "rm", "unlink", "mkdir", "opendir"] as const;

/** Runs `work` and gives what it returned with each call it made, as `<function> <path>`. Nothing else may use the file system meanwhile. */
export async function fileCalls<T>(work: () => T | Promise<T>): Promise<{ value: T; calls: string[] }> {
	const calls: string[] = [], undo: (() => void)[] = [];
	const wrap = (target: Record<string, unknown>, names: readonly string[]) => {
		for (const name of names) {
			const real = target[name];
			if (typeof real !== "function") continue;
			const counted = (...args: unknown[]) => { if (typeof args[0] === "string") calls.push(`${name} ${args[0]}`); return (real as (...a: unknown[]) => unknown).apply(target, args); };
			target[name] = Object.assign(counted, real);
			undo.push(() => { target[name] = real; });
		}
	};
	wrap(fs as never, SYNC);
	wrap(fsp as never, ASYNC);
	syncBuiltinESMExports();
	try { return { value: await work(), calls }; } finally {
		for (const back of undo) back();
		syncBuiltinESMExports();
	}
}

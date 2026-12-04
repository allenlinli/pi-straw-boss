import { localConfig } from "./gitconfig.ts";
import { readFileSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

// Which checkout a working folder belongs to. A linked worktree has a `.git` *file* (`gitdir: <repo>/.git/worktrees/<name>`), a main checkout a `.git` folder, a submodule a `.git` file into `.git/modules/`.

export type Checkout =
	| { kind: "linked"; root: string; gitdir: string }
	| { kind: "main"; root: string }
	| { kind: "submodule"; root: string }
	| { kind: "none" };

/** The two facts the walk needs from the disk; injected so a table test needs no disk. */
export interface Disk { kind(path: string): "file" | "dir" | undefined; read(path: string): string | undefined; stamp?(path: string): string | undefined }
export const realDisk: Disk = {
	stamp: (path) => {
		try { const s = statSync(path, { bigint: true }); return `${s.mtimeNs}:${s.size}`; } catch { return undefined; }
	},
	kind: (path) => {
		try {
			return statSync(path).isDirectory() ? "dir" : "file";
		} catch {
			return undefined;
		}
	},
	read: (path) => {
		try {
			return readFileSync(path, "utf8");
		} catch {
			return undefined;
		}
	},
};

/**
 * The physical path: symlinks resolved and the case the disk has (APFS ignores case), as lsof and `process.cwd()` report a working folder (`/tmp` is `/private/tmp` on macOS). A path that is not there is resolved from its nearest folder that is, so a removed
 * checkout is told apart the same way.
 */
export function physical(path: string): string {
	const abs = resolve(path), tail: string[] = [];
	for (let dir = abs; ; dir = dirname(dir)) {
		try {
			return join(realpathSync.native(dir), ...tail.reverse());
		} catch {
			if (dirname(dir) === dir) return abs;
			tail.push(basename(dir));
		}
	}
}

/** The nearest `.git` going up from `cwd` decides. The root is physical (`real`), so it compares with what lsof and `git worktree list` say. */
export function checkoutOf(cwd: string, disk: Disk = realDisk, real: (path: string) => string = physical): Checkout {
	for (let dir = real(cwd); ; dir = dirname(dir)) {
		const git = join(dir, ".git"), kind = disk.kind(git);
		if (kind === "dir") return { kind: "main", root: dir };
		if (kind === "file") {
			const gitdir = /^gitdir:\s*(.+?)\s*$/m.exec(disk.read(git) ?? "")?.[1];
			if (gitdir && /[\\/]worktrees[\\/][^\\/]+[\\/]?$/.test(gitdir)) {
				// As git checks it: the folder is there and its `gitdir` file points back at this `.git`. A file that only looks like a pointer is no worktree.
				const admin = resolve(dir, gitdir), back = disk.read(join(admin, "gitdir"))?.trim();
				if (disk.kind(admin) === "dir" && back && real(resolve(admin, back)) === join(dir, ".git")) return { kind: "linked", root: dir, gitdir };
				return { kind: "none" };
			}
			if (gitdir && /[\\/]modules[\\/]/.test(gitdir)) return { kind: "submodule", root: dir };
			return { kind: "none" };
		}
		if (dirname(dir) === dir) return { kind: "none" };
	}
}

type Located = Exclude<Checkout, { kind: "none" }>;
const linkedCommon = (c: Extract<Located, { kind: "linked" }>) => resolve(c.root, c.gitdir, "..", "..");

export function commonDir(c: Located, disk: Disk): string | undefined {
	if (c.kind === "linked") return physical(linkedCommon(c));
	const git = join(c.root, ".git");
	if (c.kind === "main") return git;
	const ptr = /^gitdir:\s*(.+?)\s*$/m.exec(disk.read(git) ?? "")?.[1];
	return ptr ? physical(resolve(c.root, ptr)) : undefined;
}

/** Resolve the repository checkout without changing the linked checkout's own root or kind. */
export function repositoryOf(checkout: Exclude<Checkout, { kind: "none" }>, disk: Disk): string {
	if (checkout.kind !== "linked") return checkout.root;
	const common = linkedCommon(checkout);
	for (let dir = common; dirname(dir) !== dir; dir = dirname(dir)) {
		if (basename(dir) !== "modules") continue;
		const admin = dirname(dir), worktrees = dirname(admin);
		const main = basename(admin) === ".git";
		if (!main && !(basename(worktrees) === "worktrees" && basename(dirname(worktrees)) === ".git")) continue;
		const configured = localConfig(physical(common), disk).worktree;
		if (configured) return physical(resolve(common, configured));
		const back = main ? undefined : disk.read(join(admin, "gitdir"))?.trim();
		if (!main && !back) break;
		const parent = back ? dirname(resolve(admin, back)) : dirname(admin);
		// Nested modules/ directories are administrative. A module named differently from its checkout path needs core.worktree.
		return physical(join(parent, ...relative(dir, common).split(sep).filter(part => part !== "modules")));
	}
	return physical(dirname(common));
}

export { under, rootOfRemoved } from "./paths.ts";

import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { segments } from "./heavy.ts";

// Which git commands skip the repository's hooks (the boss's decision A6, 2026-12-06): on an unattended box sb refuses an agent's `git commit`, `git push` or `git merge` that carries `--no-verify`,
// `commit -n`, or `-c core.hooksPath=…`, unless the boss granted that repository (hookgrants.ts). Pure but for reading `.git` files: the command is split as the heavy-slot guard splits it (heavy.ts
// `segments`), each segment's wrappers dropped, a `cd` followed, a `sh -c` script read again, and git's global options read before the subcommand. No process is spawned.

export type HookSub = "commit" | "push" | "merge";
/** One git call that skips hooks: the folder it runs in (after `cd` and `-C`), its `--git-dir` when it names one, the subcommand, and how it skips them. */
export interface HookSkip { dir: string; gitDir?: string; sub: HookSub; how: "--no-verify" | "-n" | "core.hooksPath" }

const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/, SUBS: readonly string[] = ["commit", "push", "merge"], SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const nameOf = (word: string) => word.replace(/^.*[\\/]/, "").replace(/\.exe$/i, "");
const tilde = (p: string) => (p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);
const at = (dir: string, p: string) => resolve(dir, tilde(p));
/** git's options that take the next word as their value (or `=value`), before the subcommand. */
const GIT_VALUED = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env", "--list-cmds", "--attr-source"]);
/** A word is `--no-verify`, or a prefix of it git takes as one (git accepts an unambiguous start of a long option; `--no-ve` could be `--no-verbose`). */
const noVerify = (w: string) => w.length >= 9 && "--no-verify".startsWith(w);
/** commit's short options that take a value: in a cluster (`-nm msg`, `-mn`), what follows one of them is its value. */
const COMMIT_VALUED = "mFcCtuS";
const commitN = (w: string) => {
	if (!/^-[A-Za-z]+$/.test(w)) return false;
	for (const c of w.slice(1)) { if (c === "n") return true; if (COMMIT_VALUED.includes(c)) return false; }
	return false;
};

/** The words of the program a segment runs, with `env`, `command`, `exec`, `time`, `nice`, `nohup`, `sudo` and leading assignments dropped; `env -C dir` moves the folder. */
function unwrap(words: readonly string[], dir: string): { w: string[]; dir: string } {
	const w = [...words];
	for (;;) {
		while (w.length && (ASSIGN.test(w[0]!) || w[0] === "{" || w[0] === "}" || w[0] === "!")) w.shift();
		const head = nameOf(w[0] ?? "");
		if (head === "env") {
			w.shift();
			while (w[0]?.startsWith("-") || (w[0] !== undefined && ASSIGN.test(w[0]))) {
				const f = w.shift()!;
				if ((f === "-C" || f === "--chdir") && w.length) dir = at(dir, w.shift()!);
				else if (f.startsWith("--chdir=")) dir = at(dir, f.slice(8));
				else if (["-u", "--unset", "-S", "--split-string"].includes(f) && w.length) w.shift();
			}
		} else if (head === "command" || head === "exec" || head === "time" || head === "nohup") { w.shift(); while (w[0]?.startsWith("-")) w.shift(); }
		else if (head === "nice") { w.shift(); while (w[0]?.startsWith("-")) if (["-n", "--adjustment"].includes(w.shift()!) && w.length) w.shift(); }
		else if (head === "sudo") { w.shift(); while (w[0]?.startsWith("-")) if (["-u", "-g", "-C", "-D", "-h", "-p", "-U"].includes(w.shift()!) && w.length) w.shift(); }
		else return { w, dir };
	}
}

/** One `git …` call's skip, if it has one. */
function gitSkip(rest: readonly string[], dir: string): HookSkip | undefined {
	let d = dir, gitDir: string | undefined, hooksPath = false, i = 0;
	const setsHooks = (kv: string) => kv.split("=")[0]!.trim().toLowerCase() === "core.hookspath";
	for (; i < rest.length; i++) {
		const w = rest[i]!;
		if (!w.startsWith("-")) break;
		const [flag, inline] = w.startsWith("--") && w.includes("=") ? [w.slice(0, w.indexOf("=")), w.slice(w.indexOf("=") + 1)] : [w, undefined];
		if (!GIT_VALUED.has(flag)) continue;
		const value = inline ?? rest[++i];
		if (value === undefined) return undefined;
		if (flag === "-C" && value) d = at(d, value);
		else if (flag === "-c" || flag === "--config-env") hooksPath ||= setsHooks(value);
		else if (flag === "--git-dir") gitDir = at(d, value);
	}
	const sub = rest[i];
	if (sub === undefined || !SUBS.includes(sub)) return undefined;
	const base = { dir: d, ...(gitDir ? { gitDir } : {}), sub: sub as HookSub };
	if (hooksPath) return { ...base, how: "core.hooksPath" };
	for (const w of rest.slice(i + 1)) {
		if (w === "--") break;
		if (noVerify(w)) return { ...base, how: "--no-verify" };
		if (sub === "commit" && commitN(w)) return { ...base, how: "-n" };
	}
	return undefined;
}

/** Every git call of `command` that skips hooks, in order, with the folder each runs in; `cwd` is where the command starts. */
export function hookSkipsOf(command: string, cwd: string, depth = 0): HookSkip[] {
	const out: HookSkip[] = [];
	let dir = cwd;
	for (const words of segments(command)) {
		const { w, dir: here } = unwrap(words, dir), head = nameOf(w[0] ?? "");
		if (head === "cd") { const to = w[1]; if (to === undefined) dir = homedir(); else if (to !== "-") dir = at(dir, to); continue; }
		if (SHELLS.has(head) && depth < 3) {
			const flag = w.findIndex((x, n) => n > 0 && /^-[a-z]*c[a-z]*$/.test(x));
			if (flag > 0 && w[flag + 1] !== undefined) out.push(...hookSkipsOf(w[flag + 1]!, here, depth + 1));
			continue;
		}
		if (head !== "git") continue;
		const hit = gitSkip(w.slice(1), here);
		if (hit) out.push(hit);
	}
	return out;
}

const isDir = (p: string) => { try { return lstatSync(p).isDirectory(); } catch { return false; } };
const isFile = (p: string) => { try { return lstatSync(p).isFile(); } catch { return false; } };
const real = (p: string) => { try { return realpathSync(p); } catch { return resolve(p); } };
/** A git dir's common dir: its `commondir` file when it has one (a linked worktree's), else itself. */
function commonOf(gitDir: string): string {
	try { return real(resolve(gitDir, readFileSync(join(gitDir, "commondir"), "utf8").trim())); } catch { return real(gitDir); }
}
/**
 * The repository a folder is in, as its git common dir (the main checkout's `.git`, which every worktree of it shares), found by reading `.git` files from `dir` up: a `.git` folder is the git dir; a `.git`
 * file names it (`gitdir: …`, relative to the file's folder). None outside a repository. A `--git-dir` given is taken as the git dir.
 */
export function repoOf(dir: string, gitDir?: string): string | undefined {
	if (gitDir) return isDir(gitDir) ? commonOf(gitDir) : undefined;
	for (let d = resolve(dir); ; d = dirname(d)) {
		const dot = join(d, ".git");
		if (isDir(dot)) return commonOf(dot);
		if (isFile(dot)) {
			const m = /^gitdir:\s*(.+?)\s*$/m.exec((() => { try { return readFileSync(dot, "utf8"); } catch { return ""; } })());
			if (m) return commonOf(isAbsolute(m[1]!) ? m[1]! : resolve(d, m[1]!));
		}
		if (dirname(d) === d) return undefined;
	}
}

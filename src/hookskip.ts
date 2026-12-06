import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { segments } from "./heavy.ts";

// Which git commands skip the repository's hooks (the boss's decision A6, 2026-12-06, and the review's R-F002): on an unattended box sb refuses an agent's `git commit`, `git push` or `git merge` that carries
// `--no-verify`, `commit -n`, `-c core.hooksPath=…`, `GIT_CONFIG_*` naming core.hooksPath, or `HUSKY=0`, and a `git config` that sets core.hooksPath, unless the boss granted that repository (hookgrants.ts).
// Pure but for reading `.git` files: heredoc bodies taken out, the command split as the heavy-slot guard splits it (heavy.ts `segments`), each segment's wrappers dropped (`xargs` among them), a `cd` and an
// `export` followed, a `sh -c` script read again, and git's global options read before the subcommand. No process is spawned. `eval` and a `git -c alias.*` that runs another command are a known limit.

export type HookSub = "commit" | "push" | "merge" | "config";
export type HookHow = "--no-verify" | "-n" | "core.hooksPath" | "GIT_CONFIG" | "HUSKY=0";
/** One git call that skips hooks: the folder it runs in (after `cd` and `-C`), its `--git-dir` when it names one, the subcommand, how it skips them, and `global` for a `git config --global|--system` no grant of one repository covers. */
export interface HookSkip { dir: string; gitDir?: string; sub: HookSub; how: HookHow; global?: true }

const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/, SUBS: readonly string[] = ["commit", "push", "merge"], SHELLS = new Set(["sh", "bash", "zsh", "dash", "ksh"]);
const nameOf = (word: string) => word.replace(/^.*[\\/]/, "").replace(/\.exe$/i, "");
const tilde = (p: string) => (p === "~" ? homedir() : p.startsWith("~/") ? join(homedir(), p.slice(2)) : p);
const at = (dir: string, p: string) => resolve(dir, tilde(p));
const setVar = (vars: Map<string, string>, word: string) => vars.set(word.slice(0, word.indexOf("=")), word.slice(word.indexOf("=") + 1));
/** git's options that take the next word as their value (or `=value`), before the subcommand. */
const GIT_VALUED = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--super-prefix", "--config-env", "--list-cmds", "--attr-source"]);
/** A word is `--no-verify`, or a prefix of it git takes as one (git accepts an unambiguous start of a long option; `--no-ve` could be `--no-verbose`). */
const noVerify = (w: string) => w.length >= 9 && "--no-verify".startsWith(w);
/** Each subcommand's options whose value is the next word (review R-F005): short ones (a cluster that ends in one takes the next word) and long ones without `=`; commit's `u` and `S` take only an attached value. */
const VALUED: Record<string, { short: string; long: readonly string[] }> = {
	commit: { short: "mFcCt", long: ["--message", "--file", "--reuse-message", "--reedit-message", "--template", "--author", "--date", "--trailer", "--cleanup", "--fixup", "--squash", "--pathspec-from-file"] },
	merge: { short: "mFsX", long: ["--message", "--file", "--strategy", "--strategy-option", "--cleanup", "--into-name"] },
	push: { short: "o", long: ["--push-option", "--repo", "--receive-pack", "--exec"] },
};
const XARGS_VALUED = new Set(["-I", "-L", "-n", "-P", "-s", "-d", "-E", "-a", "--max-args", "--max-procs", "--delimiter", "--arg-file", "--max-lines", "--max-chars"]);
/** `git config` reads, removals and edits set nothing (`--unset` puts the hooks back). */
const CONFIG_READS = new Set(["--get", "--get-all", "--get-regexp", "--get-urlmatch", "--get-color", "--get-colorbool", "--unset", "--unset-all", "--list", "-l", "--remove-section", "--rename-section", "--edit", "-e"]);
const CONFIG_VALUED = new Set(["-f", "--file", "--blob", "--type", "--default", "--comment", "--value"]);

/**
 * A command with its heredoc bodies taken out (review R-F001): after a line that opens `<<WORD`, `<<-WORD`, `<<'WORD'` or `<<"WORD"` (not a `<<<` here-string), the lines up to the one that is WORD alone
 * (tabs before it dropped for `<<-`) are text, not commands. Two heredocs on one line end in order.
 */
export function stripHeredocs(command: string): string {
	const out: string[] = [], open: { word: string; tabs: boolean }[] = [];
	for (const line of command.split("\n")) {
		if (open.length) {
			if ((open[0]!.tabs ? line.replace(/^\t+/, "") : line) === open[0]!.word) open.shift();
			continue;
		}
		out.push(line);
		for (const m of line.matchAll(/(?<!<)<<(-?)[ \t]*(?:'([^'\n]*)'|"([^"\n]*)"|\\?([A-Za-z0-9_.-]+))/g)) open.push({ word: m[2] ?? m[3] ?? m[4]!, tabs: m[1] === "-" });
	}
	return out.join("\n");
}

/** The words of the program a segment runs, with `env`, `command`, `exec`, `time`, `nice`, `nohup`, `sudo`, `xargs` and leading assignments dropped (the assignments kept in `vars`); `env -C dir` moves the folder. */
function unwrap(words: readonly string[], dir: string): { w: string[]; dir: string; vars: Map<string, string> } {
	const w = [...words], vars = new Map<string, string>();
	for (;;) {
		while (w.length && (ASSIGN.test(w[0]!) || w[0] === "{" || w[0] === "}" || w[0] === "!")) { const x = w.shift()!; if (ASSIGN.test(x)) setVar(vars, x); }
		const head = nameOf(w[0] ?? "");
		if (head === "env") {
			w.shift();
			while (w[0]?.startsWith("-") || (w[0] !== undefined && ASSIGN.test(w[0]))) {
				const f = w.shift()!;
				if (ASSIGN.test(f)) setVar(vars, f);
				else if ((f === "-C" || f === "--chdir") && w.length) dir = at(dir, w.shift()!);
				else if (f.startsWith("--chdir=")) dir = at(dir, f.slice(8));
				else if (["-u", "--unset", "-S", "--split-string"].includes(f) && w.length) w.shift();
			}
		} else if (head === "command" || head === "exec" || head === "time" || head === "nohup") { w.shift(); while (w[0]?.startsWith("-")) w.shift(); }
		else if (head === "nice") { w.shift(); while (w[0]?.startsWith("-")) if (["-n", "--adjustment"].includes(w.shift()!) && w.length) w.shift(); }
		else if (head === "sudo") { w.shift(); while (w[0]?.startsWith("-")) if (["-u", "-g", "-C", "-D", "-h", "-p", "-U"].includes(w.shift()!) && w.length) w.shift(); }
		else if (head === "xargs") { w.shift(); while (w[0]?.startsWith("-")) if (XARGS_VALUED.has(w.shift()!) && w.length) w.shift(); }
		else return { w, dir, vars };
	}
}

/** `git config … core.hooksPath <value>` sets a persistent skip (review R-F002); a read or an `--unset` does not. */
function configSets(args: readonly string[]): { global: boolean } | undefined {
	const words: string[] = [];
	let global = false;
	for (let i = 0; i < args.length; i++) {
		const a = args[i]!;
		if (a === "--global" || a === "--system") global = true;
		else if (CONFIG_READS.has(a)) return undefined;
		else if (CONFIG_VALUED.has(a)) i++;
		else if (!a.startsWith("-")) words.push(a);
	}
	if (["get", "unset", "list", "remove-section", "rename-section", "edit"].includes(words[0] ?? "")) return undefined;
	if (words[0] === "set") words.shift();
	return words[0]?.toLowerCase() === "core.hookspath" && words.length >= 2 ? { global } : undefined;
}

/** Whether the variables a git call runs with name core.hooksPath through `GIT_CONFIG_PARAMETERS` or `GIT_CONFIG_KEY_<n>`. */
const varsHooks = (vars: ReadonlyMap<string, string>) => [...vars].some(([k, v]) => (k === "GIT_CONFIG_PARAMETERS" && /core\.hookspath/i.test(v)) || (/^GIT_CONFIG_KEY_\d+$/.test(k) && v.trim().toLowerCase() === "core.hookspath"));

/** One `git …` call's skip, if it has one; `vars` is what it runs with (the exports before it and its own assignments). */
function gitSkip(rest: readonly string[], dir: string, vars: ReadonlyMap<string, string>): HookSkip | undefined {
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
	const sub = rest[i], base = { dir: d, ...(gitDir ? { gitDir } : {}) };
	if (sub === "config") return ((c) => (c ? { ...base, sub: "config" as const, how: "core.hooksPath" as const, ...(c.global ? { global: true as const } : {}) } : undefined))(configSets(rest.slice(i + 1)));
	if (sub === undefined || !SUBS.includes(sub)) return undefined;
	const hit = (how: HookHow): HookSkip => ({ ...base, sub: sub as HookSub, how });
	if (hooksPath) return hit("core.hooksPath");
	if (varsHooks(vars)) return hit("GIT_CONFIG");
	const valued = VALUED[sub]!, args = rest.slice(i + 1);
	for (let n = 0; n < args.length; n++) {
		const w = args[n]!;
		if (w === "--") break;
		if (noVerify(w)) return hit("--no-verify");
		if (valued.long.includes(w)) { n++; continue; }
		if (!/^-[A-Za-z]+$/.test(w)) continue;
		for (let k = 1; k < w.length; k++) {
			const c = w[k]!;
			if (sub === "commit" && c === "n") return hit("-n");
			if (valued.short.includes(c)) { if (k === w.length - 1) n++; break; }
			if (sub === "commit" && (c === "u" || c === "S")) break;
		}
	}
	return vars.get("HUSKY") === "0" ? hit("HUSKY=0") : undefined;
}

/** Every git call of `command` that skips hooks, in order, with the folder each runs in; `cwd` is where the command starts, `exported` what an `export` before it set. */
export function hookSkipsOf(command: string, cwd: string, depth = 0, exported = new Map<string, string>()): HookSkip[] {
	const out: HookSkip[] = [];
	let dir = cwd;
	for (const words of segments(stripHeredocs(command))) {
		const { w, dir: here, vars } = unwrap(words, dir), head = nameOf(w[0] ?? ""), runs = new Map([...exported, ...vars]);
		if (head === "export") { for (const x of w.slice(1)) if (ASSIGN.test(x)) setVar(exported, x); continue; }
		if (head === "cd") { const to = w[1]; if (to === undefined) dir = homedir(); else if (to !== "-") dir = at(dir, to); continue; }
		if (SHELLS.has(head) && depth < 3) {
			const flag = w.findIndex((x, n) => n > 0 && /^-[a-z]*c[a-z]*$/.test(x));
			if (flag > 0 && w[flag + 1] !== undefined) out.push(...hookSkipsOf(w[flag + 1]!, here, depth + 1, runs));
			continue;
		}
		if (head !== "git") continue;
		const hit = gitSkip(w.slice(1), here, runs);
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

import { randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readPolicy } from "./link/policy.ts";
import { type HookSkip, hookSkipsOf, repoOf } from "./hookskip.ts";
import type { Kit } from "./state.ts";

// Hook grants (the boss's decision A6, 2026-12-06): on an unattended box, sb refuses an agent's git commit, push or merge that skips the repository's hooks (hookskip.ts) unless the boss granted that
// repository for a while. The boss grants at the box's pi terminal, directly or through Straw Link operate: `/boss hooks grant <repo|.> <hours> <reason>`, at most 7 days; `/boss hooks revoke <id>` ends one;
// `/boss hooks` lists them. They live in `<state dir>/hookgrants.json`. An attended computer (no unattended policy) is unchanged: the guard lets everything through there.

export const HOOK_GRANTS_FILE = "hookgrants.json";
export const MAX_GRANT_HOURS = 168;
export interface HookGrant { id: string; repo: string; reason: string; until: number; at: number }

const fileOf = (stateDir: string) => join(stateDir, HOOK_GRANTS_FILE);
function readAll(stateDir: string): HookGrant[] {
	try {
		const raw = (JSON.parse(readFileSync(fileOf(stateDir), "utf8")) as { grants?: unknown }).grants;
		return (Array.isArray(raw) ? raw : []).flatMap((g: Record<string, unknown> | null) => (typeof g?.id === "string" && typeof g.repo === "string" && typeof g.reason === "string" && typeof g.until === "number" && typeof g.at === "number" ? [{ id: g.id, repo: g.repo, reason: g.reason, until: g.until, at: g.at }] : []));
	} catch {
		return [];
	}
}
function writeAll(stateDir: string, grants: HookGrant[]): void {
	mkdirSync(stateDir, { recursive: true });
	const file = fileOf(stateDir), temp = `${file}.${process.pid}.tmp`;
	try {
		writeFileSync(temp, `${JSON.stringify({ v: 1, grants })}\n`, { mode: 0o600 });
		renameSync(temp, file);
	} catch (error) {
		rmSync(temp, { force: true });
		throw error;
	}
}
/** The grants in force at `now`. A file that cannot be read grants nothing. */
export const readGrants = (stateDir: string, now: number): HookGrant[] => readAll(stateDir).filter((g) => g.until > now);
/** The grant in force for a repository (its git common dir), if any. */
export const grantFor = (stateDir: string, repo: string, now: number): HookGrant | undefined => readGrants(stateDir, now).find((g) => g.repo === repo);
/** A new grant of `hours` (more than 0, at most 168) for `repo`; lapsed grants are dropped as the file is written. */
export function addGrant(stateDir: string, g: { repo: string; hours: number; reason: string }, now: number): HookGrant {
	if (!(g.hours > 0 && g.hours <= MAX_GRANT_HOURS)) throw new Error(`A grant lasts more than 0 and at most ${MAX_GRANT_HOURS} hours (7 days)`);
	const grant: HookGrant = { id: `h${randomBytes(3).toString("hex")}`, repo: g.repo, reason: g.reason.replace(/\s+/g, " ").trim().slice(0, 200), until: now + Math.round(g.hours * 3_600_000), at: now };
	writeAll(stateDir, [...readGrants(stateDir, now), grant]);
	return grant;
}
/** Ends the grant `id` names (its whole id, or a start of four or more characters that names one), if one does. */
export function revokeGrant(stateDir: string, id: string): HookGrant | undefined {
	const all = readAll(stateDir), q = id.trim().toLowerCase(), hits = all.filter((g) => g.id === q || (q.length >= 4 && g.id.startsWith(q)));
	if (hits.length !== 1) return undefined;
	writeAll(stateDir, all.filter((g) => g !== hits[0]));
	return hits[0];
}

const clock = (at: number) => new Date(at).toLocaleString("sv-SE", { hour12: false }).slice(0, 16);
const USAGE = "Usage: /boss hooks [grant <repo|.> <hours> <reason> | revoke <id>]";
/** `/boss hooks …`: the list, a grant, or a revoke, as the text the boss is told. `cwd` is the session's folder (`.`); `attended` says whether the guard holds here at all. */
export function bossHooks(args: string, o: { stateDir: string; cwd: string; now: number; attended: boolean }): string {
	const line = args.trim(), note = o.attended ? "\nThis computer is attended: sb does not guard git hooks here; grants count on an unattended box." : "";
	if (line === "" || line === "list") {
		const live = readGrants(o.stateDir, o.now);
		return `${live.length ? live.map((g) => `${g.id} · ${g.repo} · until ${clock(g.until)} · ${g.reason}`).join("\n") : "No hook grants: on this box agents run git commit, push and merge with their hooks."}${note}`;
	}
	const revoke = /^revoke\s+(\S+)$/.exec(line);
	if (revoke) return ((g) => (g ? `Revoked ${g.id} (${g.repo}).` : `No hook grant "${revoke[1]}" (or that start names more than one): /boss hooks lists them.`))(revokeGrant(o.stateDir, revoke[1]!));
	const grant = /^grant\s+(?:"([^"]+)"|(\S+))\s+(\S+)(?:\s+([\s\S]+))?$/.exec(line);
	if (!grant) return USAGE;
	const path = grant[1] ?? grant[2]!, hours = /^\d+(?:\.\d+)?h?$/.test(grant[3]!) ? Number(grant[3]!.replace(/h$/, "")) : NaN, reason = grant[4]?.trim() ?? "";
	if (!(hours > 0 && hours <= MAX_GRANT_HOURS)) return `A grant lasts 1 to ${MAX_GRANT_HOURS} hours (more than 0, at most 7 days): ${USAGE.slice(7)}`;
	if (!reason) return `Say the reason after the hours: ${USAGE.slice(7)}`;
	const repo = repoOf(resolve(o.cwd, path === "~" || path.startsWith("~/") ? join(homedir(), path.slice(1)) : path));
	if (!repo) return `There is no git repository at ${path} (from ${o.cwd}).`;
	const g = addGrant(o.stateDir, { repo, hours, reason }, o.now);
	return `Granted ${g.id}: agents may skip git hooks in ${g.repo} until ${clock(g.until)} (${JSON.stringify(g.reason)}). /boss hooks revoke ${g.id} ends it.${note}`;
}
export const HOOKS_ARGUMENTS = Object.entries({ hooks: "List the grants that let agents skip git hooks on this unattended box", "hooks grant": "Let agents skip git hooks in a repository for a while: hooks grant <repo|.> <hours> <reason> (at most 168 hours)", "hooks revoke": "End a hook grant: hooks revoke <id>" }).map(([value, description]) => ({ value, label: value, description }));

/** How a skip is named in a refusal. */
const HOW: Record<HookSkip["how"], string> = { "--no-verify": "--no-verify", "-n": "-n", "core.hooksPath": "core.hooksPath", GIT_CONFIG: "GIT_CONFIG_* naming core.hooksPath", "HUSKY=0": "HUSKY=0" };
/** The refusal of a call that skips hooks: why, and the command that would allow it. */
const refusal = (h: HookSkip, repo: string | undefined) => h.global
	? `sb: this box is unattended, so an agent may not set core.hooksPath with git config --global or --system: it skips the hooks of every repository on this box, and no grant covers that. Set it in one repository, which a grant can cover, or ask the boss.`
	: repo
		? `sb: this box is unattended, so an agent's git ${h.sub} may not skip the repository's hooks (${HOW[h.how]}) in ${repo}. Run the hooks and fix what they report, or ask the boss to allow it for a while at this box's pi terminal (directly or through Straw Link operate): /boss hooks grant ${repo} <hours> <reason>.`
		: `sb: this box is unattended, so an agent's git ${h.sub} may not skip hooks (${HOW[h.how]}), and there is no git repository where it runs, so no grant can name it. Run it in the repository's folder with its hooks.`;
const GRANTS_REFUSAL = `sb: this box is unattended, and its hook grants are the boss's: an agent may not write, edit or name ${HOOK_GRANTS_FILE}. The boss grants at this box's pi terminal with /boss hooks.`;
/** A `write` or `edit` path as pi reads it: a leading `@` dropped. */
const named = (path: unknown) => typeof path === "string" && basename(path.replace(/^@/, "").trim()) === HOOK_GRANTS_FILE;

interface GuardPi { on: ExtensionAPI["on"] }
/**
 * The guard at pi's `tool_call` on an unattended device: a `bash` or `MonitorCreate` command with a git call that skips hooks is refused unless its repository is granted (a `git config --global|--system`
 * setting core.hooksPath always), and an agent's `write` or `edit` of the grants file, or a command that names it, is refused (review R-F003).
 */
export function hookGuard(pi: GuardPi, d: { stateDir: string; attended(): boolean; now?(): number }): void {
	pi.on("tool_call", (event, ctx) => {
		const input = event.input as { command?: unknown; path?: unknown } | undefined;
		if (event.toolName === "write" || event.toolName === "edit") return named(input?.path) && !d.attended() ? { block: true, reason: GRANTS_REFUSAL } : undefined;
		if (event.toolName !== "bash" && event.toolName !== "MonitorCreate") return undefined;
		const command = input?.command;
		if (typeof command !== "string") return undefined;
		const touches = command.includes(HOOK_GRANTS_FILE), hits = hookSkipsOf(command, (ctx as { cwd?: string } | undefined)?.cwd ?? process.cwd());
		if ((!hits.length && !touches) || d.attended()) return undefined;
		if (touches) return { block: true, reason: GRANTS_REFUSAL };
		const now = (d.now ?? Date.now)();
		for (const h of hits) {
			const repo = repoOf(h.dir, h.gitDir);
			if (h.global || !repo || !grantFor(d.stateDir, repo, now)) return { block: true, reason: refusal(h, repo) };
		}
		return undefined;
	});
}
/** Whether this device is attended, read at each call: anything but a policy that reads unattended (review R-F004: a refused, broken policy leaves the guard off, as on an attended computer). */
export function attendedOf(kit: Pick<Kit, "cfg">): () => boolean {
	const home = kit.cfg.link?.home ?? homedir(), agentDir = kit.cfg.env.PI_CODING_AGENT_DIR ?? join(home, ".pi", "agent");
	return () => readPolicy({ home, agentDir, ...kit.cfg.link?.policy }).mode !== "unattended";
}
/** The guard of a session in Herdr, a child, or a headless run. */
export const registerHookGuard = (kit: Pick<Kit, "pi" | "cfg" | "guiDir">): void => hookGuard(kit.pi, { stateDir: kit.cfg.stateDir ?? kit.guiDir, attended: attendedOf(kit) });

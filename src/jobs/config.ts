import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { HeavyClass } from "../heavy.ts";
import { NAME } from "../link/jobwire.ts";

// What a device declares it runs for its teammates (docs/specs/2026-12-06-straw-link-later.md, D1 and D4): `jobs` on a box (its admin writes them, next to `workers`) and `evidence` on the device that
// holds database access. Read from `<state dir>/config.json` at each use, so a change applies at once. A malformed entry is left out, never half-read; nobody's message adds or changes one.

/** A box's named job (§1 "Definitions live on the box"): the repository of the team's project, the program and its arguments (no shell), the heavy class, its points, its time limit, the regex of its result line, and whether its worktree stays. */
export interface JobDef { repo: string; argv: string[]; class: HeavyClass; points: number; timeoutMin: number; summary?: RegExp; keep: boolean }
const CLASSES: readonly string[] = ["test", "build", "browser"];
const REPO = /^[A-Za-z0-9._-]{1,100}$/;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
export const readConfig = (stateDir: string): Record<string, unknown> => { try { const v = JSON.parse(readFileSync(join(stateDir, "config.json"), "utf8")) as unknown; return isObject(v) ? v : {}; } catch { return {}; } };
const argvOf = (v: unknown): string[] | undefined => (Array.isArray(v) && v.length > 0 && v.length <= 64 && v.every((a) => typeof a === "string" && a.length > 0 && a.length <= 4096 && !a.includes("\0")) ? (v as string[]) : undefined);

/** The box's jobs by name. */
export function readJobs(stateDir: string): Map<string, JobDef> {
	const out = new Map<string, JobDef>(), jobs = readConfig(stateDir).jobs;
	if (!isObject(jobs)) return out;
	for (const [name, v] of Object.entries(jobs)) {
		if (!NAME.test(name) || !isObject(v) || typeof v.repo !== "string" || !REPO.test(v.repo) || v.repo === "." || v.repo === "..") continue;
		const argv = argvOf(v.argv), cls = v.class ?? "test", points = v.points ?? 1, timeoutMin = v.timeoutMin ?? 60;
		if (!argv || typeof cls !== "string" || !CLASSES.includes(cls) || typeof points !== "number" || !(points > 0 && points <= 10) || typeof timeoutMin !== "number" || !(timeoutMin >= 1 && timeoutMin <= 24 * 60)) continue;
		let summary: RegExp | undefined;
		if (v.summary !== undefined) { try { summary = typeof v.summary === "string" && v.summary.length <= 300 ? new RegExp(v.summary, "m") : undefined; } catch { continue; } if (!summary) continue; }
		out.set(name, { repo: v.repo, argv, class: cls as HeavyClass, points, timeoutMin, ...(summary ? { summary } : {}), keep: v.keep === true });
	}
	return out;
}

/**
 * A device's evidence targets (§2 "The capable device declares it"): the program and its arguments (no shell; `{file}` stands for the query's file), whether the query goes on stdin or in `query.sql`,
 * who approves each query (D4: `auto`, `standing`, `boss`), its time limit, and the most bytes of output kept. The config never holds a credential: the program uses what this computer's user has.
 */
export interface EvidenceTarget { argv: string[]; stdin: "query" | "file"; approve: "auto" | "standing" | "boss"; timeoutSec: number; maxBytes: number }
/** `requesters` (D5): `team`, any roster member of a team this device runs, or a list of device ids. */
export interface EvidenceConfig { requesters: "team" | string[]; targets: Map<string, EvidenceTarget> }
const DEVICE = /^[a-z2-7]{26}$/;
export function readEvidence(stateDir: string): EvidenceConfig {
	const v = readConfig(stateDir).evidence, targets = new Map<string, EvidenceTarget>();
	if (!isObject(v)) return { requesters: "team", targets };
	const requesters = Array.isArray(v.requesters) ? v.requesters.filter((d): d is string => typeof d === "string" && DEVICE.test(d)) : "team";
	if (isObject(v.targets)) for (const [name, t] of Object.entries(v.targets)) {
		if (!NAME.test(name) || !isObject(t)) continue;
		const argv = argvOf(t.argv), stdin = t.stdin ?? "query", approve = t.approve ?? "standing", timeoutSec = t.timeoutSec ?? 300, maxBytes = t.maxBytes ?? 1024 * 1024;
		if (!argv || (stdin !== "query" && stdin !== "file") || (stdin === "file") !== argv.some((a) => a.includes("{file}"))) continue;
		if ((approve !== "auto" && approve !== "standing" && approve !== "boss") || typeof timeoutSec !== "number" || !(timeoutSec >= 1 && timeoutSec <= 3600) || typeof maxBytes !== "number" || !(maxBytes >= 1024 && maxBytes <= 64 * 1024 * 1024)) continue;
		targets.set(name, { argv, stdin, approve, timeoutSec, maxBytes: Math.floor(maxBytes) });
	}
	return { requesters, targets };
}

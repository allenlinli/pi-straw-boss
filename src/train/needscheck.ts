import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { gitRoot, readApps } from "./appsconfig.ts";
import { parseSlip } from "./accept.ts";
import { compareSemver, type Need, needsOf, semver } from "./needs.ts";
import { isObject } from "./spec.ts";

// The check of a car's `needs:` (todo #254, needs.ts) against the needed app's auto targets: their version sources in apps.json, read with `fetchVersion` (or a caller's reader), and compared. A source that is not configured is a refusal;
// a version that is lower, or that cannot be read now (the network is down, the target answers no JSON), holds the car: it stays received and waits, since nothing about the car itself is wrong and a later check passes on its own.

export type VersionSource = { target: string; path: string; timeoutSec?: number } & ({ url: string } | { argv: string[]; cwd: string; env?: Record<string,string> });
const runFile = promisify(execFile);
const BYTE_LIMIT = 1_000_000;
const PATH_RE = /^[A-Za-z0-9_$-]+(?:\.[A-Za-z0-9_$-]+)*$/;
/** How long one version read may take. */
export const VERSION_READ_MS = 10_000;

/** The version sources of an app: its auto targets' `version` in apps.json at `dir`. A refusal when the file, the app, or a source cannot be read, and when no auto target names one (fail closed). */
export function versionSources(dir: string, app: string): VersionSource[] | { refusal: string } {
	const read = readApps(dir);
	if (!read.ok) return { refusal: `sb: ${read.refusal.replace(/, so integration\.accept of the app is unknown$/, "")}, so the version of ${app} is unknown` };
	const entry = read.apps.find((a) => a.name === app), targets = isObject(entry?.integration) ? entry.integration.targets : undefined;
	if (!entry) return { refusal: `sb: ${read.file} has no app named ${app}, so no car can need it` };
	const out: VersionSource[] = [];
	for (const [target, value] of Object.entries(isObject(targets) ? targets : {})) {
		if (!isObject(value) || value.mode !== "auto" || value.version === undefined) continue;
		const v = value.version, where = `${read.file}: app ${app}: integration.targets.${target}.version`;
		if (!isObject(v) || ("url" in v) === ("argv" in v)) return { refusal: `sb: ${where} requires exactly one of url or argv` };
		if (typeof v.path !== "string" || !PATH_RE.test(v.path)) return { refusal: `sb: ${where}.path must be keys joined by dots, such as meta.version` };
		const timeoutSec = v.timeoutSec;
		if (timeoutSec !== undefined && (typeof timeoutSec !== "number" || !Number.isInteger(timeoutSec) || timeoutSec < 1 || timeoutSec > 60)) return { refusal: `sb: ${where}.timeoutSec must be an integer from 1 to 60` };
		const base = { target, path: v.path, ...(timeoutSec === undefined ? {} : { timeoutSec }) };
		if ("argv" in v) {
			if (!Array.isArray(v.argv) || !v.argv.length || !v.argv.every(a => typeof a === "string") || !v.argv[0]) return { refusal: `sb: ${where}.argv must name an executable followed by string arguments` };
			if (v.env !== undefined && (!isObject(v.env) || !Object.values(v.env).every(e => typeof e === "string"))) return { refusal: `sb: ${where}.env must map names to strings` };
			out.push({ ...base, argv: v.argv, cwd: gitRoot(dir), env: v.env as Record<string,string> | undefined });
			continue;
		}
		if (typeof v.url !== "string") return { refusal: `sb: ${where}.url must be a URL` };
		let url: URL;
		try { url = new URL(v.url); } catch { return { refusal: `sb: ${where}.url is not a URL` }; }
		if (url.protocol !== "https:" && url.protocol !== "http:") return { refusal: `sb: ${where}.url must be http or https` };
		out.push({ ...base, url: v.url });
	}
	return out.length ? out : { refusal: `sb: app ${app} has no auto target with a version source in ${read.file}, so a car that needs it cannot be checked: give one, as integration.targets.<target> = { "mode": "auto", "version": { "url": "https://…/meta", "path": "meta.version" } }` };
}

/** The value at a dotted path of a JSON answer, as a version text; undefined when it is not a string or number there. */
export function versionAt(body: unknown, path: string): string | undefined {
	let at: unknown = body;
	for (const key of path.split(".")) at = isObject(at) ? at[key] : Array.isArray(at) && /^\d+$/.test(key) ? at[Number(key)] : undefined;
	return typeof at === "string" ? at.trim() : typeof at === "number" ? String(at) : undefined;
}

export type Fetched = { version: string } | { error: string };
export interface NeedsResult { refusals: string[]; held: string[] }

/** What the needs of the slips mean now: refusals (a wrong config fails closed) and holds (a lower version, or one that cannot be read), each naming the car, the need and the target. `fetch` reads one source; one read per source. */
export async function needsCheck(slips: readonly { car: string; needs: readonly Need[] }[], dir: string, fetch: (s: VersionSource) => Promise<Fetched>): Promise<NeedsResult> {
	const refusals: string[] = [], held: string[] = [], reads = new Map<string, Promise<Fetched>>();
	for (const { car, needs } of slips) {
		for (const need of needs) {
			const sources = versionSources(dir, need.app);
			if (!Array.isArray(sources)) { refusals.push(`sb: car ${car} needs ${need.app}@${need.version}: ${sources.refusal.replace(/^sb: /, "")}`); continue; }
			for (const s of sources) {
				const key = JSON.stringify(s);
				if (!reads.has(key)) reads.set(key, fetch(s).catch((e: Error) => ({ error: e.message })));
				const got = await reads.get(key)!, word = `sb: held: car ${car} needs ${need.app}@${need.version}`;
				if ("error" in got) held.push(`${word}, and the version on ${s.target} cannot be read now (${got.error.slice(0, 160)}); it waits, and a later check reads it again`);
				else if (!semver(got.version)) held.push(`${word}, and ${s.target} answers ${JSON.stringify(got.version.slice(0, 40))} at ${s.path}, which is no semver; it waits`);
				else if (compareSemver(got.version, need.version) < 0) held.push(`${word}; ${s.target} runs ${got.version}: it waits until ${need.app} ${need.version} or later is deployed there`);
			}
		}
	}
	return { refusals, held };
}

/** One version source read over HTTP: the JSON answer's value at its path, or why it could not be read. */
export async function fetchVersion(s: VersionSource): Promise<Fetched> {
	try {
		const timeout = s.timeoutSec === undefined ? VERSION_READ_MS : s.timeoutSec * 1000;
		let text: string;
		if ("argv" in s) {
			try {
				const answer = await runFile(s.argv[0]!, s.argv.slice(1), { cwd: s.cwd, env: { ...process.env, ...s.env }, timeout, killSignal: "SIGKILL", maxBuffer: BYTE_LIMIT });
				text = answer.stdout;
			} catch { return { error: "version command failed or exceeded its limits" }; }
		} else {
			const answer = await fetch(s.url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(timeout), redirect: "error" });
			if (!answer.ok || Number(answer.headers.get("content-length")) > BYTE_LIMIT) {
				await answer.body?.cancel();
				return { error: answer.ok ? "version response exceeds 1 MB" : `HTTP ${answer.status}` };
			}
			const reader = answer.body?.getReader();
			if (!reader) return { error: "empty version response" };
			const decoder = new TextDecoder();
			let size = 0;
			text = "";
			try {
				for (;;) {
					const chunk = await reader.read();
					if (chunk.done) break;
					size += chunk.value.byteLength;
					if (size > BYTE_LIMIT) { await reader.cancel(); return { error: "version response exceeds 1 MB" }; }
					text += decoder.decode(chunk.value, { stream: true });
				}
				text += decoder.decode();
			} finally { reader.releaseLock(); }
		}
		const version = versionAt(JSON.parse(text), s.path);
		return version === undefined ? { error: `no version at ${s.path}` } : { version };
	} catch (error) { return { error: (error as Error).message }; }
}

/** The needs of the slips of a text (a slip file, a manifest's blocks): a refusal when the project's apps.json is not found (`dir`), else `needsCheck`. Nothing when no slip needs anything. */
export function slipNeeds(blocks: string | readonly string[], dir: string | undefined, read: (s: VersionSource) => Promise<Fetched> = fetchVersion): Promise<NeedsResult> {
	const slips = (typeof blocks === "string" ? [blocks] : blocks).map(parseSlip).map((p) => ({ car: p.tickets[0] ?? p.fields.car ?? "?", needs: needsOf(p.entries, p.fields.car).needs })).filter((x) => x.needs.length);
	if (!slips.length) return Promise.resolve({ refusals: [], held: [] });
	if (dir === undefined) return Promise.resolve({ refusals: [`sb: car ${slips[0]!.car} needs ${slips[0]!.needs[0]!.app}: no apps.json is found to read its version source`], held: [] });
	return needsCheck(slips, dir, read);
}

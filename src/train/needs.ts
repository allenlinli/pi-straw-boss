import { isName } from "./spec.ts";

// A car that needs another app's version deployed first (todo #254): the slip's `needs: <app>@<semver>`, one key per app, repeatable. The car may depart only when every auto target of the needed app that names a version source runs that
// version or a later one. Straw Boss knows no app: the source is the target's own config in apps.json, `integration.targets.<target>` as `{ "mode": "auto", "version": { "url": "https://…", "path": "Meta.version" } }` (the plain `"auto"`
// and `"strict"` stay as they were). Three outcomes: a refusal (the slip or the config is wrong: an app with no version source fails closed), held (the version is lower, or cannot be read now: the car waits received, never dropped),
// or ready. This file is pure (the slip's parse reads it); needscheck.ts reads apps.json and the targets.

export const SEMVER_RE = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
export interface Need { app: string; version: string }
const NEED_RE = /^([A-Za-z0-9._-]{1,64})@(\S+)$/;

/** The parts of a semver (a leading `v` allowed, build metadata ignored), or undefined when it is none. */
export function semver(text: string): { core: [number, number, number]; pre: string[] } | undefined {
	const m = SEMVER_RE.exec(text.trim());
	return m ? { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ? m[4].split(".") : [] } : undefined;
}
/** Semver precedence of two versions (negative when `a` is lower): the core, then a pre-release below its release, its identifiers numeric below alphanumeric. */
export function compareSemver(a: string, b: string): number {
	const x = semver(a), y = semver(b);
	if (!x || !y) throw new Error(`sb: ${!x ? a : b} is not a semver`);
	for (let i = 0; i < 3; i++) if (x.core[i] !== y.core[i]) return x.core[i]! - y.core[i]!;
	if (!x.pre.length || !y.pre.length) return y.pre.length - x.pre.length;
	for (let i = 0; i < Math.min(x.pre.length, y.pre.length); i++) {
		const p = x.pre[i]!, q = y.pre[i]!, pn = /^\d+$/.test(p), qn = /^\d+$/.test(q);
		if (p === q) continue;
		if (pn && qn) return Number(p) - Number(q);
		return pn ? -1 : qn ? 1 : p < q ? -1 : 1;
	}
	return x.pre.length - y.pre.length;
}

/** The slip's `needs:` lines, and what is wrong with them: each `<app>@<semver>`, one per app, never the slip's own app. */
export function needsOf(entries: readonly { key: string; value: string; line: number }[], own?: string): { needs: Need[]; problems: string[] } {
	const needs: Need[] = [], problems: string[] = [];
	for (const { key, value, line } of entries) {
		if (key !== "needs") continue;
		const m = NEED_RE.exec(value), at = `sb: slip line ${line}: needs:`;
		if (!m || !isName(m[1])) { problems.push(`${at} ${JSON.stringify(value.slice(0, 80))} is not <app>@<semver> (one app per needs: line; repeat the key for another)`); continue; }
		if (!semver(m[2]!)) { problems.push(`${at} ${JSON.stringify(m[2]!.slice(0, 40))} is not a semver (such as 1.66.0 or 1.66.0-beta.3)`); continue; }
		if (own !== undefined && m[1] === own) { problems.push(`${at} the car's own app ${own} is no need`); continue; }
		if (needs.some((n) => n.app === m[1])) { problems.push(`${at} app ${m[1]} twice`); continue; }
		needs.push({ app: m[1]!, version: m[2]!.replace(/^v/, "") });
	}
	return { needs, problems };
}

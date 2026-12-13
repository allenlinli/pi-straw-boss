import { isName } from "./spec.ts";

/** Only the slip can carry a free-form note. Remove one balanced suffix before splitting on commas. */
function beforeNote(raw: string): string {
	if (!raw.endsWith(")")) return raw;
	let depth = 0, quoted = false;
	for (let i = raw.length - 1; i >= 0; i--) {
		const c = raw[i];
		if (c === '"') quoted = !quoted;
		else if (!quoted && c === ")") depth++;
		else if (!quoted && c === "(" && --depth === 0) {
			return raw.slice(i + 1, -1).trim() ? raw.slice(0, i).trimEnd() : raw;
		}
	}
	return raw;
}

/** A manifest gives the app's auto targets for checking mode annotations. A slip can never set a mode. */
export function targetNames(raw: string, where: string, auto?: readonly string[]): string[] | { refusal: string } {
	const bad = () => ({ refusal: `sb: ${where}: use target names (comma-separated or a list), or none alone; got ${JSON.stringify(raw.slice(0, 150))}` });
	if (/^none$/i.test(raw)) return [];
	const list = auto ? raw : beforeNote(raw);
	const container = list.startsWith("[") && list.endsWith("]") || list.startsWith("{") && list.endsWith("}");
	const body = container ? list.slice(1, -1).trim() : list;
	if (!body) return container && auto ? [] : bad();
	const out = new Set<string>();
	for (const item of body.split(/[,，]/)) {
		const match = /^(["']?)([A-Za-z0-9._-]+)\1(?:\s*\((auto|strict)\)|\s*[:=]\s*["']?(auto|strict)["']?)?$/.exec(item.trim());
		if (!match || !isName(match[2]) || /^none$/i.test(match[2])) return bad();
		const name = match[2], mode = match[3] ?? match[4];
		if (mode && auto && mode !== (auto.includes(name) ? "auto" : "strict")) return { refusal: `sb: ${where}: ${name} is not ${mode} in the app's settings` };
		out.add(name);
	}
	return [...out].sort();
}

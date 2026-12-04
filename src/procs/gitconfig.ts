import { join } from "node:path";
import type { Disk } from "./worktree.ts";

interface Config { worktree?: string; origin?: string }
const escapes = new Map([["n", "\n"], ["t", "\t"], ["b", "\b"], ['"', '"'], ["\\", "\\"]]);
const configs = new WeakMap<Disk, Map<string, { stamp: string; config: Config }>>();

// Only local settings count: never follow includes or apply global URL rewrites.
function parse(text: string): Config {
	const config: Config = {};
	let section = "", sub: string | undefined;
	const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
	for (let i = 0; i < lines.length; i++) {
		let line = lines[i]!.trimStart();
		if (!line || /^[;#]/.test(line)) continue;
		if (line.startsWith("[")) {
			const header = /^\[([\w.-]+)(?:\s+"((?:[^"\\]|\\.)*)")?\]\s*/.exec(line);
			if (!header) return {};
			section = header[1]!.toLowerCase(); sub = header[2];
			line = line.slice(header[0].length);
			if (!line || /^[;#]/.test(line)) continue;
		}
		const field = /^([a-z][\w-]*)\s*(?:=\s*(.*)|([;#].*)?)$/i.exec(line);
		if (!field || !section) return {};
		let raw = field[2] ?? "", value = "", space = "", quoted = false;
		for (let pos = 0; pos < raw.length; pos++) {
			let ch = raw[pos]!;
			if (!quoted && (ch === "#" || ch === ";")) break;
			if (ch === "\\") {
				if (++pos === raw.length) { raw = lines[++i] ?? ""; pos = -1; continue; }
				const escape = escapes.get(raw[pos]!);
				if (escape === undefined) return {};
				ch = escape;
			} else if (ch === '"') { quoted = !quoted; continue; }
			else if (!quoted && /[ \t]/.test(ch)) { space += ch; continue; }
			value += space + ch; space = "";
		}
		if (quoted) return {};
		const key = field[1]!.toLowerCase();
		if (section === "core" && sub === undefined && key === "worktree") config.worktree = value;
		if (((section === "remote" && sub === "origin") || (section === "remote.origin" && sub === undefined)) && key === "url") config.origin ??= value;
	}
	return config;
}

export function localConfig(common: string, disk: Disk): Config {
	const file = join(common, "config"), stamp = disk.stamp?.(file);
	let cache = configs.get(disk);
	const hit = cache?.get(common);
	if (hit && hit.stamp === stamp) return hit.config;
	const config = parse(disk.read(file) ?? "");
	if (stamp !== undefined) {
		if (!cache) configs.set(disk, cache = new Map());
		cache.set(common, { stamp, config });
	} else cache?.delete(common);
	return config;
}

export function originName(common: string, disk: Disk): string | undefined {
	const url = localConfig(common, disk).origin;
	if (!url || /[\s\\\p{Cc}]/u.test(url)) return undefined;
	let path: string | undefined;
	if (/^(?:https?|ssh):\/\/[^/?#]/i.test(url)) {
		try { const u = new URL(url); if (u.hostname) path = u.pathname; } catch { return undefined; }
	} else path = /^(?:[\w.-]+@)?(?:[\w.-]+|\[[\da-f:]+\]):(?![:/]{2})(.+)$/i.exec(url)?.[1];
	return path?.replace(/\/+$/, "").split("/").at(-1)?.replace(/\.git$/i, "") || undefined;
}

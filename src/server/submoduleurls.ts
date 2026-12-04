import { lstatSync } from "node:fs";
import { join } from "node:path";
import type { BookDeps } from "./carcontext.ts";

/** Read the path and URL from the same subsection, not from one named after the app. An ambiguous path or URL supplies no remote. */
export async function submoduleUrls(root: string, git: BookDeps["git"]): Promise<Map<string, string | undefined>> {
	const byPath = new Map<string, string | undefined>();
	try {
		const file = join(root, ".gitmodules");
		if (!lstatSync(file).isFile()) return byPath;
		const config = await git(root, ["config", "--no-includes", "--file", file, "--null", "--get-regexp", "^submodule\\..+\\.(path|url)$"]);
		const sections = new Map<string, { path: string[]; url: string[] }>();
		// --null separates records with NUL and the key from its value with the first newline.
		for (const row of config.split("\0")) {
			const i = row.indexOf("\n");
			if (i < 0) continue;
			const key = row.slice(0, i), field = key.endsWith(".path") ? "path" : "url", name = key.slice(0, -(field.length + 1));
			const section: { path: string[]; url: string[] } = sections.get(name) ?? { path: [], url: [] };
			section[field].push(row.slice(i + 1));
			sections.set(name, section);
		}
		for (const { path, url } of sections.values()) for (const p of path) byPath.set(p, !byPath.has(p) && path.length === 1 && url.length === 1 ? url[0] : undefined);
	} catch { /* no usable .gitmodules */ }
	return byPath;
}

/** Git treats the project repository name as a directory: ../api.git names its sibling. Keep the transport/authority verbatim and refuse unusual paths rather than guessing their meaning. */
export function relativeSubmoduleUrl(base: string | undefined, relative: string): string | undefined {
	if (!base || /[?#%\\]/.test(base)) return undefined;
	const match = /^((?:https|ssh):\/\/[^/]+\/|[^/:]+:\/?)(.+)$/i.exec(base);
	if (!match) return undefined;
	const clean = (part: string) => /^[a-z0-9_.-]+$/i.test(part) && part !== "." && part !== "..";
	const folders = match[2]!.replace(/\/$/, "").split("/"), parts = relative.split("/");
	if (!folders.every(clean)) return undefined;
	while (parts[0] === "." || parts[0] === "..") if (parts.shift() === ".." && folders.pop() === undefined) return undefined;
	return parts.length && parts.every(clean) ? match[1] + [...folders, ...parts].join("/") : undefined;
}

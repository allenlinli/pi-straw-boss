import { isAbsolute, relative, resolve } from "node:path";

/** Whether `path` is `root` or below it (a sibling that shares a prefix is not). */
export function under(path: string, root: string): boolean {
	const rel = relative(resolve(root), resolve(path));
	return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/** The longest known root above a vanished folder: the checkout it was last seen as part of. */
export function rootOfRemoved(path: string, roots: readonly string[]): string | undefined {
	return roots.filter((root) => under(path, root)).sort((a, b) => b.length - a.length)[0];
}

import { existsSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import { checkEntry, checkRepos } from "./topic.ts";

/** Validate the tower's replacement, not the stored record: an older entry must remain readable and removable verbatim. */
export function replacement(before: string[], repos: unknown, removeRepos: unknown): string[] {
	if (!Array.isArray(repos)) throw new Error("Give repos as the full replacement list");
	const next = checkRepos(repos.map((raw, i) => {
		const hint = "Put annotations in the scope text.";
		let entry: string;
		try { entry = checkEntry(raw, i + 1); } catch (error) { throw new Error(`${(error as Error).message}. ${hint}`); }
		if (!isAbsolute(entry) && entry.includes("/")) throw new Error(`repos entry ${i + 1} is relative: write the repo name, e.g. ${basename(entry)}, or an absolute path to limit the topic to an app folder`);
		// A path may contain spaces and punctuation. Accept a literal folder of that name, not prose appended to a path.
		if (isAbsolute(entry) && /[^\p{L}\p{M}\p{N}_.@/\\:-]/u.test(entry) && !existsSync(entry)) throw new Error(`repos entry ${i + 1} is not a plain path or an existing literal path. ${hint}`);
		return entry;
	}));
	const dropped = before.filter((r) => !next.includes(r));
	if (!(removeRepos === undefined || Array.isArray(removeRepos)) || dropped.some((r) => !removeRepos?.includes(r)) || removeRepos?.some((r: unknown) => typeof r !== "string" || !dropped.includes(r))) {
		throw new Error(`repos replaces the full list. Keep every old entry, or explicitly name exactly the omitted entries in removeRepos: ${JSON.stringify(dropped)}`);
	}
	return next;
}

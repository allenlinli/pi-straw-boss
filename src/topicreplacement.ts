import { existsSync } from "node:fs";
import { basename, isAbsolute } from "node:path";
import { checkEntry, checkRepos, entryName } from "./topic.ts";

/** Validate the tower's replacement, not the stored record: an older entry must remain readable and removable verbatim. */
export function replacement(before: string[], repos: unknown, removeRepos: unknown): string[] {
	if (!Array.isArray(repos)) throw new Error("Give repos as the full replacement list");
	const labels = before.map(raw => ({ raw, label: entryName(raw) }));
	const stored = (input: unknown) => {
		if (typeof input !== "string") return undefined;
		if (before.includes(input)) return input;
		const matches = labels.filter(e => e.label === input);
		if (matches.length > 1) throw new Error(`${JSON.stringify(input)} is the display name of several stored entries; give the intended entries verbatim: ${JSON.stringify(matches.map(e => e.raw))}`);
		return matches[0]?.raw;
	};
	const next = checkRepos(repos.map((raw, i) => {
		const kept = stored(raw);
		if (kept !== undefined) return kept;
		const hint = "Put annotations in the scope text.";
		let entry: string;
		try { entry = checkEntry(raw, i + 1); } catch (error) { throw new Error(`${(error as Error).message}. ${hint}`); }
		if (!isAbsolute(entry) && entry.includes("/")) throw new Error(`repos entry ${i + 1} is relative: for a whole repository, write the repo name, e.g. ${basename(entry)} if that is its name. For a subfolder of ${entry.split("/")[0]}, write its absolute path. A kept old entry may be given verbatim`);
		// A path may contain spaces and punctuation. Accept a literal folder of that name, not prose appended to a path.
		if (isAbsolute(entry) && /[^\p{L}\p{M}\p{N}_.@/\\:-]/u.test(entry) && !existsSync(entry)) throw new Error(`repos entry ${i + 1} is not a plain path or an existing literal path. ${hint}`);
		return entry;
	}));
	const dropped = before.filter((r) => !next.includes(r));
	const removed = Array.isArray(removeRepos) ? removeRepos.map(raw => stored(raw) ?? raw) : removeRepos;
	if (!(removed === undefined || Array.isArray(removed)) || dropped.some((r) => !removed?.includes(r)) || removed?.some((r: unknown) => typeof r !== "string" || !dropped.includes(r))) {
		throw new Error(`repos replaces the full list. Keep every old entry, or explicitly name exactly the omitted entries in removeRepos: ${JSON.stringify(dropped)}`);
	}
	return next;
}

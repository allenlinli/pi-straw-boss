import { basename, relative } from "node:path";
import { originName } from "./gitconfig.ts";
import { type Disk, checkoutOf, commonDir, physical, repositoryOf } from "./worktree.ts";

/** Keep the physical repository identity separate from the names a topic may use for it. */
export function locateRepo(path: string, disk: Disk) {
	const p = physical(path), checkout = checkoutOf(p, disk);
	if (checkout.kind === "none") return undefined;
	const at = { root: checkout.root, repo: repositoryOf(checkout, disk), rel: relative(checkout.root, p) };
	return { at, checkout };
}

export function namedRepo(location: NonNullable<ReturnType<typeof locateRepo>>, name: string, disk: Disk): boolean {
	const want = name.toLowerCase();
	if (basename(location.at.repo).toLowerCase() === want) return true;
	const common = commonDir(location.checkout, disk);
	return !!common && originName(common, disk)?.toLowerCase() === want;
}

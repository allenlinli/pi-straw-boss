import type { Mark } from "./marks.ts";

interface ChildDisplay { file?: string; mark: Mark; text: string }

/** The launch key identifies a run, the optional file key the work it continues. Both are opaque. */
export interface ChildLaunch<R extends ChildDisplay> { launch: string; resumeAt: number; at: number; row: R }

/** Compare across parents in reading order. Activity breaks resume ties; an exact tie keeps the first launch. */
export function displayedChildren<R extends ChildDisplay>(parents: readonly (readonly ChildLaunch<R>[])[], limit: number): R[][] {
	const newest = new Map<string, ChildLaunch<R>>();
	for (const launches of parents) for (const c of launches) {
		const file = c.row.file;
		if (file === undefined) continue;
		const held = newest.get(file);
		if (!held || c.resumeAt > held.resumeAt || (c.resumeAt === held.resumeAt && c.at > held.at)) newest.set(file, c);
	}
	// Keep every observation of the winning launch, even when two parents show it. Unidentified work never competes.
	return parents.map(launches => launches
		.filter(c => c.row.file === undefined || newest.get(c.row.file)?.launch === c.launch)
		.map(c => c.row)
		.sort((a, b) => Number(a.mark === "done") - Number(b.mark === "done") || a.text.localeCompare(b.text))
		.slice(0, limit));
}

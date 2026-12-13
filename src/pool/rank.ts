import { tierOf } from "../priority.ts";
import { type Item, urgentProven } from "./rule.ts";
import { queueAt } from "./timeblock.ts";

/** Shared-pool §6. A tracker read is itself proof. A local label alone never buys urgency, even on a record later bound to a ticket. */
export function claimPriority(it: Item): 1 | 2 | 3 | 4 {
	if (it.source) {
		const p = it.source.priority;
		return p === 1 || p === 2 || p === 4 ? p : 3;
	}
	if (urgentProven(it)) return 1;
	const tier = tierOf(it.task.metadata?.priority);
	return tier === "high" ? 2 : tier === "low" ? 4 : 3;
}

/** Within a tier every queue time loses the same aging steps, so compare the queue entry times (also the tie-break for urgent). Direction breaks only a time tie. */
export function rank(items: readonly Item[], directed: (it: Item) => boolean): Item[] {
	return items.map(it => ({ it, priority: claimPriority(it), at: queueAt(it), directed: directed(it) }))
		.sort((a, b) => a.priority - b.priority || a.at - b.at || Number(b.directed) - Number(a.directed))
		.map(x => x.it);
}

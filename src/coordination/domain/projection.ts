import { commanding, type Mark } from "./marks.ts";

/** A base already counts the children themselves. In a list of rows, a commander alone counts as work. */
export function attention(scope: "base" | "rows", marks: readonly Mark[]): "waiting" | "working" | undefined {
	if (marks.includes("waiting")) return "waiting";
	if (marks.includes("working") || (scope === "rows" && marks.includes("commanding"))) return "working";
}

interface RelayedFacts {
	mark: Mark;
	base: Mark;
	live: boolean;
	ended: boolean;
	tower: boolean;
	background: boolean;
	monitoring: boolean;
	question: boolean;
}

interface RelayedActivity {
	mark: Mark;
	base: Mark;
	revived: boolean;
	reason: "watching" | "question" | undefined;
}

/** Work can outlive a completion record, but only a live session can wake again.
 * A question wins the mark even then. A tower keeps its work reason during the wait. */
export function relayedActivity({ mark, base, live, ended, tower, background, monitoring, question }: RelayedFacts): RelayedActivity {
	const occupied = background || monitoring;
	const revived = live && occupied && (ended || mark === "done");
	if (revived && mark === "done") mark = "idle";
	const active = occupied && (!ended || revived);
	if (active) mark = commanding(mark, [], true);
	const watching = active && mark === "commanding";
	return {
		mark: question ? "waiting" : mark,
		base: question || base === "waiting" ? "waiting" : watching ? "working" : base,
		revived,
		reason: question && !tower ? "question" : watching ? "watching" : undefined,
	};
}

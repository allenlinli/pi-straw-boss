import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { sessionModelRegistry } from "@weihung1017/maestro/pi/subagents/model-registry";

// Rank suggestions only. Pi accepts fuzzy --model values; never send one to the launcher.
function distance(a: string, b: string): number {
	if (a && b.includes(a)) return 0;
	const row = Array.from({ length: a.length + 1 }, (_, i) => i);
	for (let i = 0; i < b.length; i++) {
		let previous = row[0]!;
		row[0] = i + 1;
		for (let j = 1; j <= a.length; j++) {
			const old = row[j]!;
			row[j] = Math.min(old + 1, row[j - 1]! + 1, previous + Number(a[j - 1] !== b[i]));
			previous = old;
		}
	}
	return row[a.length]!;
}

/** Only pi sees the authenticated, scoped subagent catalogue. Check before moving todos or sending a tower run's call to the server. */
export function checkMainModel(ctx: ExtensionContext | undefined, { model, role }: { model?: unknown; role?: unknown }): void {
	if (model === undefined) return;
	if (role !== undefined) throw new Error("model is for a new main only: omit role");
	const available = ctx?.modelRegistry ? sessionModelRegistry(ctx).available() : [];
	const refs = available.map(m => `${m.provider}/${m.id}`);
	if (typeof model === "string" && refs.includes(model)) return;
	const query = String(model).slice(0, 200).toLowerCase();
	const closest = refs.map(ref => ({ ref, score: distance(query, ref.toLowerCase()) }))
		.sort((a, b) => a.score - b.score).slice(0, 5).map(x => x.ref);
	throw new Error(`Expected an exact authenticated provider/model-id, got ${JSON.stringify(model).slice(0, 200)}. ${closest.length ? `Closest matches: ${closest.join(", ")}` : "No authenticated models are available."}`);
}

// A change is only a nudge to reread the owners. No ids, counts or changes are kept here.
const watchers = new Map<string, Set<() => void>>();
export function onAttentionChange(dir: string, fn: () => void): () => void {
	const subs = watchers.get(dir) ?? new Set();
	watchers.set(dir, subs.add(fn));
	return () => { subs.delete(fn); if (!subs.size) watchers.delete(dir); };
}
export function attentionChanged(dir: string | undefined): void {
	if (dir) for (const cb of watchers.get(dir) ?? []) cb();
}

// Work order (docs/specs/2026-12-03-priority-load.md §5). Times are epoch milliseconds.
const base = { low: 1, normal: 2, high: 3, urgent: 4 } as const;
export type Tier = keyof typeof base;
export const isTier = (v: unknown): v is Tier => typeof v === "string" && Object.hasOwn(base, v);
export const tierOf = (v: unknown): Tier => isTier(v) ? v : "normal";
export interface OrderItem { id: string; queuedAt: number; tier?: Tier }
/** An unfinished dependency, including one that is not queued itself. */
export type Edge = readonly [dependent: string, prerequisite: string];
interface Key { due: number; queuedAt: number; id: string }
export interface Rank { id: string; key: Key; tier: Tier; blocked: boolean; depth: number }
const text = (a: string, b: string) => a < b ? -1 : Number(a > b);
const byTime = (a: Key, b: Key) => a.queuedAt - b.queuedAt || text(a.id, b.id);
const byKey = (a: Key, b: Key) => a.due - b.due || byTime(a, b);
/** Same inherited key: first its furthest prerequisite, then immutable id. */
export const compareRank = (a: Rank, b: Rank): number => byKey(a.key, b.key) || b.depth - a.depth || text(a.id, b.id);
function own({ id, queuedAt, tier = "normal" }: OrderItem, stepMin: number): Rank {
	const due = tier === "urgent" ? -Infinity : queuedAt - base[tier] * stepMin * 60_000;
	return { id, key: { due, queuedAt, id }, tier, depth: 0, blocked: false };
}
interface Node { rank: Rank; needs: Node[]; users: Node[]; outside: boolean; group?: Group }
interface Group { members: Node[]; inherited?: Key; tier: Tier; depth: number }
const higher = (a: Tier, b: Tier) => base[a] >= base[b] ? a : b;
const earliest = (own: Key, inherited?: Key) => inherited && byKey(inherited, own) < 0 ? inherited : own;

/** Strongly connected components in dependent-first order (Kosaraju). Both walks use a stack: a long todo chain need not fit the JS call stack. */
function groupsOf(nodes: Iterable<Node>): Group[] {
	const seen = new Set<Node>(), finished: Node[] = [];
	for (const root of nodes) {
		if (seen.has(root)) continue;
		const stack = [{ node: root, next: 0 }];
		seen.add(root);
		while (stack.length) {
			const top = stack[stack.length - 1]!, next = top.node.needs[top.next++];
			if (!next) { finished.push(top.node); stack.pop(); }
			else if (!seen.has(next)) { seen.add(next); stack.push({ node: next, next: 0 }); }
		}
	}
	const groups: Group[] = [];
	for (const root of finished.reverse()) {
		if (root.group) continue;
		const g: Group = { members: [root], tier: "low", depth: 0 };
		root.group = g;
		for (const node of g.members) for (const user of node.users) if (!user.group) { user.group = g; g.members.push(user); }
		groups.push(g);
	}
	return groups;
}

/** Derive key* for each item in O(items + edges). Use compareRank to sort, or take the minimum unblocked rank for one grant.
 * Edges name unfinished prerequisites only. A prerequisite outside the queue still blocks. `cycles` names the oldest cut once per component for the caller's priority-cycle notice. */
export function orderKey(items: readonly OrderItem[], edges: readonly Edge[], stepMin = 60) {
	const nodes = new Map<string, Node>(), ranks = new Map<string, Rank>(), cycles: string[] = [];
	for (const item of items) {
		const rank = own(item, stepMin);
		nodes.set(item.id, { rank, needs: [], users: [], outside: false }); ranks.set(item.id, rank);
	}
	for (const [d, p] of edges) {
		const child = nodes.get(d), parent = nodes.get(p);
		if (!child) continue;
		if (parent) { child.needs.push(parent); parent.users.push(child); } else child.outside = true;
	}
	for (const g of groupsOf(nodes.values())) {
		const first = g.members[0]!, cyclic = g.members.length > 1 || first.needs.includes(first);
		const cut = g.members.reduce((a, b) => byTime(a.rank.key, b.rank.key) <= 0 ? a : b);
		if (cyclic) cycles.push(cut.rank.id);
		// Only the cut may go first in a cycle, and not around a real blocker outside it. Within it, keep the members' own keys instead of feeding them back into each other.
		const blocked = g.members.some(n => n.outside || n.needs.some(p => p.group !== g));
		let best = first.rank.key;
		for (const { rank } of g.members) {
			rank.key = earliest(rank.key, g.inherited); rank.depth = g.depth; rank.blocked = blocked || (cyclic && rank !== cut.rank);
			best = earliest(best, rank.key); g.tier = higher(g.tier, rank.tier);
		}
		for (const node of g.members) {
			node.rank.tier = g.tier;
			for (const p of node.needs) {
				const next = p.group!;
				if (next === g) continue;
				next.inherited = earliest(best, next.inherited); next.tier = higher(next.tier, g.tier); next.depth = Math.max(next.depth, g.depth + 1);
			}
		}
	}
	return { ranks, cycles };
}

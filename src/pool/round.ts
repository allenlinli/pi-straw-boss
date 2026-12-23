import { setImmediate as yieldToRequests } from "node:timers/promises";
import { createPoolReader } from "./reader.ts";
import type { Item, Links } from "./rule.ts";
import { poolEnabled, storeOf } from "./store.ts";

/** One minute's look, never shared with the next. Each pass still observes changes since the previous
 * pass, including work another process wrote while we awaited a delivery. Keep the order of projects. */
export function poolRound(stateDir: string) {
	const reader = createPoolReader(stateDir);
	async function* projects() {
		let first = true;
		for (const { key } of reader.projects()) {
			if (!first) await yieldToRequests();
			first = false;
			const { project, items, links } = reader.read(key);
			if (project !== undefined) yield { key, project, items, links };
		}
	}
	const across = (links: Links[]): Links => token => {
		for (const resolve of links) {
			const state = resolve(token);
			if (state !== undefined) return state;
		}
		return undefined;
	};
	return {
		projects,
		read: reader.read,
		async items() {
			const items: Item[] = [];
			if (poolEnabled(stateDir)) for await (const pool of projects()) for (const item of pool.items) items.push(item);
			return items;
		},
		async device() {
			if (!poolEnabled(stateDir)) return undefined;
			const items: Item[] = [], links: Links[] = [];
			for await (const pool of projects()) {
				for (const item of pool.items) items.push(item);
				links.push(pool.links());
			}
			return { items, link: across(links) };
		},
		/** A wait can name a project that has no pool folder here (for example a pending push). */
		links(project?: string): Links {
			const pools = reader.projects();
			if (project === undefined) return across(pools.map(p => reader.read(p.key).links()));
			const listed = pools.find(p => p.project === project);
			const pool = listed && reader.read(listed.key);
			return pool?.project === project ? pool.links() : storeOf(project, 0).linkStates();
		},
	};
}
export type PoolRound = ReturnType<typeof poolRound>;

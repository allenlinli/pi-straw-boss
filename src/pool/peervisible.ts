import type { Item } from "./rule.ts";

/** Peer reports include temporary waits and session-directed work, even before a pull can proceed. */
export function peerVisible(item: Item): boolean {
	return item.state === "open" && !item.dispatch && !item.source && item.forUser === undefined;
}

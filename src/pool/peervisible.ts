import type { Item } from "./rule.ts";

/** 「隱藏永遠不能拉的工作」: mirror the permanent exclusions of both pull paths in away.ts,
 * not claimability now. Temporary waits and requests a posting session can approve stay visible. */
export function peerVisible(item: Item): boolean {
	if (item.state !== "open" || item.kind !== "once" || item.from || item.device) return false;
	if (item.dispatch || item.source || item.forUser !== undefined) return false;
	return !item.for || item.posted.by.startsWith("session:");
}

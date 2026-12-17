import { fileOfEntry, pageThrough } from "../headhistory.ts";
import { PAGE } from "../history.ts";
import type { Found, Ref } from "../net.ts";
import type { Hub } from "../watch.ts";
import { type EventReader, readerKey } from "./file.ts";

export const foundOf = (hub: Hub, key: string): Found | undefined => (hub.transcripts && /^t[0-9a-f]{16}$/.test(key) ? hub.transcripts.lookup(key) : hub.lookup(key));

/** Check the key's current reach as well as the original guard: either can change across an await. */
export function stillReadable(ref: Ref | undefined, file: string, guard?: EventReader) {
	return ref?.file === file && readerKey(file, ref.guard) === readerKey(file, guard) && (!guard || guard.check()?.file === file);
}

async function entry(hub: Hub, found: Found, id: string) {
	const file = await fileOfEntry(hub, found, id);
	if (!file) return;
	const reader = hub.readers.acquire(file, found.guard);
	try {
		const item = await reader.entry(id);
		if (!found.guard || stillReadable(foundOf(hub, found.key), file, found.guard)) return item;
	} finally {
		hub.readers.release(file, found.guard);
	}
}

/** GET /api/image/<key>/<entry id>/<n>: the entry's n-th image as bytes rather than a base64 history item. */
export async function image(hub: Hub, [key, id, n]: string[]): Promise<{ type: string; bytes: Buffer } | undefined> {
	const found = key ? foundOf(hub, key) : undefined, i = Number(n);
	if (!found?.file || !id || !Number.isInteger(i) || i < 0) return;
	const pic = (await entry(hub, found, id))?.pics?.[i], hit = pic && /^data:(image\/(?:png|jpeg|jpg|gif|webp));base64,(.*)$/s.exec(pic);
	return hit ? { type: hit[1]!, bytes: Buffer.from(hit[2]!, "base64") } : undefined;
}

/** GET /api/history/<key>?before=<entry id>&limit=<n>, /api/entry/<key>/<entry id>, and (operate only) /api/transcripts. */
export async function api(hub: Hub, [kind, key, id]: string[], query: URLSearchParams): Promise<{ status: number; body: unknown }> {
	const missing = { status: 404, body: { error: "not found" } };
	if (kind === "transcripts" && key === undefined) return hub.transcripts ? hub.transcripts.list(query) : missing;
	const found = key ? foundOf(hub, key) : undefined, file = found?.file;
	if (!found || !file) return missing;
	if (kind === "history") {
		const body = await pageThrough(hub, found, query.get("before") ?? undefined, Math.min(300, Math.max(1, Number(query.get("limit")) || PAGE)));
		return !found.guard || stillReadable(foundOf(hub, key!), file, found.guard) ? { status: 200, body } : missing;
	}
	const item = kind === "entry" && id ? await entry(hub, found, id) : undefined;
	return item ? { status: 200, body: item } : missing;
}

import { readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { archives, directory, entryName, EVENT_ID, heldMessages, inherited, owned, parse, pending } from "./queuejournal.ts";
import type { QueuedEvent } from "./towerstore.ts";

export class QueueFull extends Error {}
export class NoticeHeld extends Error {}
const seqOf = (name: string) => Number(/^(\d+)-/.exec(name)?.[1] ?? NaN);
const json = (name: string) => name.endsWith(".json");

/** The single server writer checks both limits immediately before publishing a new row.
 * Neither a notice flood nor its parked backlog may consume the last request places. */
export function admit(dir: string, max: number, kind: QueuedEvent["kind"] | "unpark"): number {
	const legacy = join(dir, "parked"), files = readdirSync(dir).filter(json), all = new Set(files);
	if (statSync(legacy, { throwIfNoEntry: false })) for (const f of readdirSync(legacy).filter(json)) all.add(f);
	const reserve = kind === "notice" ? Math.min(max - 1, Math.ceil(max / 10)) : 0;
	const full = (limit: number, scope: string) => new QueueFull(`Tower queue full (${limit} ${scope}${reserve ? `; ${reserve} places reserved for requests` : ""}); retry after review or settlement`);
	if (kind !== "unpark" && all.size >= 2 * max - reserve) throw full(2 * max - reserve, "including parked");
	if (files.length >= max - reserve) {
		const held = inherited(dirname(dir));
		let waiting = 0;
		for (const f of files) {
			if (held.has(f)) continue;
			try { if ((JSON.parse(readFileSync(join(dir, f), "utf8")) as QueuedEvent)?.parked) continue; } catch { /* count unreadable rows */ }
			if (++waiting >= max - reserve) throw full(max - reserve, "waiting");
		}
	}
	// A closed tower has lost service.seq. Reserve every archived sequence for a later restore.
	let next = 0;
	for (const f of [...all, ...archives(dirname(dir))]) if (Number.isSafeInteger(seqOf(f))) next = Math.max(next, seqOf(f) + 1);
	return next;
}

interface NoticeInput extends Omit<QueuedEvent, "seq" | "id"> { messageId: string }
type Plan = { kind: "append" } | { kind: "duplicate" | "coalesced" | "stale"; row: QueuedEvent };
// Only these periodic readings use capops.ts's kind:subject:sample key. A transition,
// request, tool failure or an unknown producer never shares a row on the strength of its text.
const series = (key: string) => /^(capacity:(?:stale|under|silent):.+):\d+$/.exec(key)?.[1];
const same = (e: QueuedEvent, n: NoticeInput) => e.kind === "notice" && e.text === n.text && e.from?.id === n.from?.id && e.from?.name === n.from?.name &&
	e.note === n.note && e.routeNotice === n.routeNotice && e.dlv === n.dlv;
const matches = (e: QueuedEvent, n: NoticeInput) => same(e, n) && (e.messageId === n.messageId || e.repeats?.some(r => r.messageId === n.messageId));

/** Decide from durable evidence, not the status reader (which skips unreadable files).
 * Only a fresh tail may grow. An offer already has an in-memory copy that run-taken will write back. */
export function planNotice(base: string, n: NoticeInput, live?: { seq: number; offered?: ReadonlyMap<string, QueuedEvent> }): Plan {
	const queue = join(base, "queue"), fenced = inherited(base);
	for (const row of pending(base)?.rows ?? []) fenced.add(entryName(row));
	const held = () => new NoticeHeld("Tower notice already held for review; not queued again");
	let tail: QueuedEvent | undefined, stale: QueuedEvent | undefined;
	const here = new Set<string>();
	let last = (live?.seq ?? 0) - 1;
	for (const dir of [queue, join(queue, "parked")]) {
		if (!directory(dir)) continue;
		for (const name of readdirSync(dir).filter(json)) {
			if (Number.isSafeInteger(seqOf(name))) last = Math.max(last, seqOf(name));
			if (here.has(name) || fenced.has(name)) continue;
			here.add(name);
			const e = parse<QueuedEvent>(owned(join(dir, name)));
			if (!e || !Number.isSafeInteger(e.seq) || !EVENT_ID.test(e.id) || entryName(e) !== name) throw new Error("Ambiguous queue row");
			if (dir !== queue || e.parked) {
				if (matches(e, n)) throw held();
				continue;
			}
			if (!e.drop && matches(e, n)) return { kind: "duplicate", row: e };
			if (n.quiet && e.kind === "notice" && e.quiet && e.drop && !e.taken && e.messageId === n.messageId) stale = e;
			if (!tail || e.seq > tail.seq) tail = e;
		}
	}
	for (const e of heldMessages(base, "notice")) if (matches(e, n)) throw held();
	if (stale) return { kind: "stale", row: stale };
	const subject = series(n.messageId);
	if (subject && live && tail && tail.seq === last && same(tail, n) && !tail.quiet && !tail.taken && !tail.flag && !tail.crashes && !tail.again && !tail.drop &&
		!live.offered?.has(tail.id) && tail.messageId && series(tail.messageId) === subject && (tail.repeats?.length ?? 0) < 31) {
		return { kind: "coalesced", row: { ...tail, repeats: [...(tail.repeats ?? []), { messageId: n.messageId, at: n.at }] } };
	}
	return { kind: "append" };
}

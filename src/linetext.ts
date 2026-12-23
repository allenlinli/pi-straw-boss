import { clock } from "./capacity.ts";
import type { After, Entry, Est, LineLook, Past, Waiter } from "./lines.ts";
import type { Left } from "./procs/family.ts";

// The words of the resource lines (lines.ts): the times a person writes (`10-20m`, `30m`, `08:00`), the forecast of a turn, and the text of `turn list`. Pure.

const UNIT: Readonly<Record<string, number>> = { s: 1000, m: 60_000, min: 60_000, h: 3600_000 }, MAX_MS = 7 * 24 * 3600_000;
/** `45s`, `10m`, `1h30m`, `1.5h` in ms. */
export function parseSpan(text: string): number | undefined {
	const parts = [...text.trim().matchAll(/(\d+(?:\.\d+)?)\s*(h|min|m|s)/g)], ms = parts.reduce((n, [, v, u]) => n + Number(v) * UNIT[u!]!, 0);
	return parts.length && parts.map((p) => p[0]).join("") === text.trim() && ms > 0 && ms <= MAX_MS ? Math.round(ms) : undefined;
}
/** `10-20m`, `90s-5m`, `1-2h`, or one figure for both ends; a low end with no unit has the high end's. */
export function parseRange(text: string): Est | undefined {
	const ends = text.trim().split(/\s*[-–]\s*/);
	if (ends.length > 2) return undefined;
	const high = parseSpan(ends.at(-1)!), unit = /(h|min|m|s)$/.exec(ends.at(-1)!)?.[1] ?? "", low = ends.length === 1 ? high : parseSpan(/^[\d.]+$/.test(ends[0]!) ? `${ends[0]}${unit}` : ends[0]!);
	return low !== undefined && high !== undefined && low <= high ? { low, high } : undefined;
}
/** A time of day that passed no more than this long ago is met; longer ago it is tomorrow's. */
const PASSED_MS = 4 * 3600_000;
/** `08:00` (the next one, unless it passed within 4 hours), a date and time (`2026-12-24T08:00`), or another entry's id. */
export function parseAfter(text: string, now: number): After | undefined {
	const t = text.trim(), hm = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(t);
	if (hm) {
		const day = (n: number) => { const d = new Date(now); d.setDate(d.getDate() + n); d.setHours(Number(hm[1]), Number(hm[2]), 0, 0); return d.getTime(); };
		return { at: [day(-1), day(0), day(1)].find((at) => now - at <= PASSED_MS)! };
	}
	if (/^\d{4}-\d\d-\d\dT\d\d:\d\d/.test(t)) return ((at) => (Number.isNaN(at) ? undefined : { at }))(Date.parse(t));
	return /^[0-9a-f]{8,32}$/.test(t) ? { entry: t } : undefined;
}

/** `45 s`, `22 min`, `1 h 40 min`. */
export function spanText(ms: number): string {
	const s = Math.round(ms / 1000), m = Math.round(s / 60), h = Math.floor(m / 60);
	return s < 100 ? `${s} s` : m < 100 ? `${m} min` : m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
}
/** `10–20 min`, `1–2 h`, `45 s – 5 min`, or one figure. */
export function rangeText({ low, high }: Est): string {
	const a = spanText(low), b = spanText(high), unit = (t: string) => /^\d+ (s|min|h)$/.exec(t)?.[1];
	return a === b ? a : unit(a) && unit(a) === unit(b) ? `${a.split(" ")[0]}–${b}` : `${a} – ${b}`;
}

const COUNT = ["", "one", "two", "three", "four", "five"];
/** What an estimate misses: said when more than half of the key's last five runs fell outside it. A failed or stopped run may have ended early, so it says nothing of how long the job takes. */
export function missText(past: readonly Past[], key: string, est: Est): string | undefined {
	const last = past.filter((r) => r.key === key && (r.end === "done" || r.end === "cap")).slice(-5), out = last.filter((r) => r.ms < est.low || r.ms > est.high), capped = last.filter((r) => r.end === "cap").length;
	if (out.length * 2 <= last.length) return undefined;
	const took = rangeText({ low: Math.min(...last.map((r) => r.ms)), high: Math.max(...last.map((r) => r.ms)) });
	return `you said ${rangeText(est)}; the last ${last.length === 1 ? "one" : COUNT[last.length]} took ${took}${capped ? ` (${capped} stopped at ${capped === 1 ? "its" : "their"} cap)` : ""}`;
}

/** When each waiter's turn comes, in ms from now, by the low ends and by the high ends: a forecast, never a promise. Nothing while a pause has no end. `ran`: how long a turn's program has run, nothing before it started. */
export function forecast(l: LineLook, now: number, ran: (e: Entry) => number | undefined): Map<string, Est> {
	const out = new Map<string, Est>();
	if (l.pause && l.pause.until === undefined) return out;
	const from = Math.max(0, (l.pause?.until ?? now) - now), asc = (a: number, b: number) => a - b;
	const starts = (side: "low" | "high") => {
		const ends = new Map<string, number>(), start = new Map<string, number>();
		const left = l.holders.map(({ entry: e }) => {
			if (!e) return 0;
			const past = ran(e) ?? 0, rest = e.passBy !== undefined ? (side === "low" ? 0 : Math.max(0, e.passBy - now)) : Math.max(0, (side === "low" ? e.est.low : past <= e.est.high ? e.est.high : e.cap) - past); // past its range it may run to its cap
			ends.set(e.id, rest);
			return rest;
		}).sort(asc);
		const free = left.length >= l.width ? left.slice(left.length - l.width) : [...Array<number>(l.width - left.length).fill(0), ...left]; // a narrowed line passes on only once enough turns ended
		const queue = l.waiters.filter((w) => !w.carried && (side === "high" || !w.kept)); // a kept place may come back or not; a carried entry has no turn of its own
		const ready = ({ entry: { after: a } }: Waiter) => (!a ? 0 : "at" in a ? a.at - now : ends.get(a.entry) ?? (queue.some((q) => q.entry.id === a.entry) ? Infinity : 0));
		while (queue.length) {
			free.sort(asc);
			const soon = queue.map(ready), next = Math.max(from, free[0]!), able = soon.findIndex((t) => t <= next), first = able >= 0 ? able : soon.indexOf(Math.min(...soon));
			const at = Math.max(next, Number.isFinite(soon[first]!) ? soon[first]! : 0), [w] = queue.splice(first, 1), end = at + w!.entry.est[side];
			start.set(w!.entry.id, at);
			ends.set(w!.entry.id, end);
			free[0] = end;
		}
		return start;
	};
	const low = starts("low"), high = starts("high");
	for (const { entry: { id }, carried } of l.waiters) if (!carried) {
		const b = high.get(id)!, a = low.get(id) ?? b;
		out.set(id, { low: Math.min(a, b), high: Math.max(a, b) });
	}
	return out;
}
/** How long a turn has run, by the wall clock. */
export const ranOf = (now: number) => (e: Entry) => (e.startedAt === undefined ? undefined : Math.max(0, now - e.startedAt));
export const forecastText = (f: Est | undefined) => (f ? `forecast: in ${rangeText(f)}` : "no forecast");

const untilText = (until: number | undefined, now: number) => (until !== undefined ? ` until ${clock(until, now)}` : "");
export const pauseText = (l: LineLook, now: number) => (l.pause ? `paused${untilText(l.pause.until, now)}${l.pause.why ? `: ${l.pause.why}` : ""}` : undefined);
/** `not before 08:00`, `after MP-1 gate`: what an entry waits for besides its turn. */
export function afterText(after: After, l: LineLook, now: number): string {
	if ("at" in after) return `not before ${clock(after.at, now)}`;
	const other = l.waiters.find((w) => w.entry.id === after.entry)?.entry ?? l.holders.find((h) => h.entry?.id === after.entry)?.entry;
	return `after ${other ? `«${other.what}»` : after.entry}`;
}
/** Who asked for the front, and why. */
export const frontText = (e: Entry) => (e.urgent ? `urgent: ${e.urgent}` : e.boss ? "front: a turn the boss started" : e.tier === "urgent" ? "urgent, by its todo" : undefined);
/** Who was put where, while the other one still waits. */
const pinText = (e: Entry, l: LineLook) => { const at = e.pin?.before ?? e.pin?.behind, other = l.waiters.find((w) => w.entry.id === at)?.entry; return other && `put ${e.pin!.before === undefined ? "behind" : "before"} «${other.what}»`; };
/** Whether the session of the run an entry counts on said that it does this work too. */
export const agreed = (l: LineLook, e: Entry) => [...l.holders, ...l.waiters].some((x) => x.entry?.id === e.with && x.entry?.carries?.includes(e.id));
/** Why a waiter does not stand where its age and tier put it, or is passed over. */
export function whyText({ entry: e, kept, unmet, carried }: Waiter, l: LineLook, now: number): string[] {
	const carrier = [...l.holders, ...l.waiters].find((x) => x.entry?.id === e.with)?.entry;
	return [frontText(e), pinText(e, l), e.misses ? "missed its turn once" : undefined, carried ? `carried by ${carrier ? `«${carrier.what}»` : e.with}, ${agreed(l, e) ? "agreed" : "asked"}` : undefined, unmet && e.after ? afterText(e.after, l, now) : undefined, kept ? `its ${e.kind === "join" ? "session is gone" : "turn run ended"}; the place stands ${e.left !== undefined && e.news !== undefined ? "until sb told its session" : "15 minutes"}` : undefined].filter((x) => x !== undefined);
}
const END = { done: "done", failed: "failed", cap: "stopped at its cap", stopped: "stopped", dead: "its turn run died", dropped: "dropped" } as const;
/** `4711 node, 4712 dotnet and 3 more`: what a program left running. */
export function leftText(left: readonly Left[]): string {
	const names = left.slice(0, 5).map((p) => `${p.pid} ${p.program}`), more = left.length - names.length;
	return names.length ? `${names.join(", ")}${more > 0 ? ` and ${more} more` : ""}` : "something it started";
}
/** `«MP-1 gate», 12 min of 10–20 min, cap 30 min`: a turn. */
export function holderText(h: LineLook["holders"][number], ran: (e: Entry) => number | undefined): string {
	const e = h.entry, took = e && ran(e);
	if (!e) return "a turn this sb cannot read";
	return `«${e.what}», ${took === undefined ? `${e.state === "offered" ? "offered" : "not started yet"}, ${rangeText(e.est)}` : `${spanText(took)} of ${rangeText(e.est)}${took > e.cap ? ", past its cap" : took > e.est.high ? ", past its range" : ""}`}, cap ${spanText(e.cap)}${e.ran !== undefined ? `; it ended${e.end ? ` (${END[e.end] ?? e.end})` : ""} and left running: ${leftText(Array.isArray(e.behind) ? e.behind : [])}` : h.gone ? (e.kind === "join" ? "; its session is gone, and the turn stands 15 minutes for it" : "; its turn run is gone and the program still runs") : ""}${e.yield ? `; asked to make way: ${e.yield.why}` : ""}`;
}
/** The lines `turn list` prints for one line. */
export function lineText(l: LineLook, past: readonly Past[], now: number, ran: (e: Entry) => number | undefined): string {
	const times = forecast(l, now, ran), whose = (e: Entry) => [e.name ?? e.session.slice(0, 8), ...(e.title ? [`todo «${e.title}»`] : e.todo ? [`todo ${e.todo}`] : []), e.id].join(", ");
	let place = 0;
	const last = past.slice(-3).reverse();
	return [
		`${l.line}${l.width > 1 ? ` (${l.width} at once)` : ""}: ${[...(l.holders.length ? [] : ["free"]), ...(l.pause ? [pauseText(l, now)] : []), ...(l.waiters.length ? [`${l.waiters.length} in line`] : [])].join(", ") || "in use"}`,
		...l.holders.map((h) => `  now: ${holderText(h, ran)}${h.entry ? ` (${whose(h.entry)})` : ""}`),
		...l.waiters.map((w) => ((e) => `  ${w.kept ? "kept" : w.unmet || w.carried ? "–" : `${++place}.`} «${e.what}» · ${rangeText(e.est)}, cap ${spanText(e.cap)} · ${[...whyText(w, l, now), ...(w.carried ? [] : [forecastText(times.get(e.id))])].join(" · ")} (${whose(e)})`)(w.entry)),
		...last.map((r) => `  last: «${r.what}» ${END[r.end] ?? r.end}, ${spanText(r.ms)}; said ${rangeText(r.est)}${Array.isArray(r.behind) && r.behind.length ? `; left running then: ${leftText(r.behind)}` : ""}`),
	].join("\n") + "\n";
}

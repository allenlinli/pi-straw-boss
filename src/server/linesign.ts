import { type HerdrRun, type HerdrWorld, report, type Session } from "../herdr.ts";
import type { LineReading } from "../lineboard.ts";
import { type Place, placesOf } from "../lineforecast.ts";
import { type Locale, localeOf } from "../locale.ts";

// Each session's place in the resource lines, in the Herdr sidebar: the display token `sb_line` on its pane (`box2 第 2 位`, `使用 box2 中`), written by the sb server from the reading of the lines it has anyway (linewatch.ts). A session
// that is in no line has none. Herdr drops a token after 10 minutes, so one that stays the same is written again every 4.

export const LINE_TOKEN = "sb_line";
const REFRESH_MS = 4 * 60_000, NAME_MAX = 32;
const WORDS = {
	en: { using: (l: string) => `using ${l}`, offered: (l: string) => `your turn: ${l}`, place: (l: string, n: number) => `${l}: no. ${n}`, waiting: (l: string) => `${l}: in line` },
	"zh-TW": { using: (l: string) => `使用 ${l} 中`, offered: (l: string) => `輪到用 ${l}`, place: (l: string, n: number) => `${l} 第 ${n} 位`, waiting: (l: string) => `${l} 排隊中` },
};
/** One line for all the places of a session: the first of `placesOf`, and how many more there are. */
export function placeWords(places: readonly Place[], locale: Locale): string {
	const { line, at, place } = places[0]!, w = WORDS[locale], l = line.slice(0, NAME_MAX);
	return `${at === "waiting" ? (place === undefined ? w.waiting(l) : w.place(l, place)) : w[at](l)}${places.length > 1 ? ` +${places.length - 1}` : ""}`;
}

export interface LineSignDeps {
	now(): number; locale(): Locale;
	/** The pane a session runs in now, by its id or the intercom id its entry gives (`to`, a subagent's); none for one with no pane here. */ paneOf(session: string, to?: string): Promise<string | undefined>;
	/** The panes that carry the token at the server's start: an earlier server's. */ stale(): Promise<string[]>;
	/** Writes the token, or clears it. */ report(pane: string, text: string | undefined): Promise<unknown>;
}
export function createLineSign(d: LineSignDeps) {
	const shown = new Map<string, { text: string; at: number }>();
	let begun = false, busy = false;
	return async (rows: readonly LineReading[]): Promise<void> => {
		if (busy) return;
		busy = true;
		try {
			const want = new Map<string, string>(), looks = rows.map((r) => r.look), places = placesOf(looks), locale = d.locale();
			const to = new Map(looks.flatMap((l) => [...l.holders.flatMap((h) => h.entry ?? []), ...l.waiters.map((w) => w.entry)]).map((e) => [e.session, e.to]));
			for (const [session, list] of places) { const pane = await d.paneOf(session, to.get(session)).catch(() => undefined); if (pane !== undefined && !want.has(pane)) want.set(pane, placeWords(list, locale)); }
			if (!begun) { for (const pane of await d.stale()) shown.set(pane, { text: "", at: d.now() }); begun = true; }
			for (const pane of [...shown.keys()]) if (!want.has(pane)) await d.report(pane, undefined).then(() => shown.delete(pane), () => {}); // tried again at the next look
			for (const [pane, text] of want) { const was = shown.get(pane); if (was?.text !== text || d.now() - was.at >= REFRESH_MS) await d.report(pane, text).then(() => shown.set(pane, { text, at: d.now() }), () => {}); }
		} finally { busy = false; }
	};
}

export interface StartSign { stateDir: string; env: NodeJS.ProcessEnv; now(): number; run: HerdrRun; world: HerdrWorld; sessions(): Promise<Session[]>; /** The pane of a unit the net knows, subagents among them. */ unitPane(key: string): string | undefined }
/** The sign of this server, on the panes of its Herdr. */
export function startSign(o: StartSign) {
	let listed: { at: number; all: Promise<Session[]> } | undefined; // one list for the sessions of a look
	const sessions = () => (listed && o.now() - listed.at < 1000 ? listed : (listed = { at: o.now(), all: o.sessions() })).all;
	return createLineSign({
		now: o.now, locale: () => localeOf(o.env, o.stateDir),
		paneOf: async (session, to) => o.unitPane(session) ?? (await sessions()).find((s) => s.id === session || s.id === to)?.herdrLocation?.paneId,
		stale: async () => (await o.world()).panes.filter((p) => p.tokens?.[LINE_TOKEN]).map((p) => p.pane_id),
		report: (pane, text) => report(o.run, "pane", pane, { [LINE_TOKEN]: text ?? null }),
	});
}

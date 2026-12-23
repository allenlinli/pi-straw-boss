import assert from "node:assert/strict";
import { test } from "node:test";
import type { Answer } from "../gui/post.ts";
import type { HeadUnit } from "../src/nethead.ts";
import type { Net, TowerService } from "../src/net.ts";
import { alertsOf } from "../gui/alerts.ts";
import { El, page, sessionGlobals } from "./fake-dom.ts";

// Random days at the message boxes, against the real composer and the real Zen layer: two towers' boxes in Zen, Dashboard's boxes of the same sessions beside them, and everything that ends later than it began (zen-review-4-F001, F004).
// Each word typed is one of a kind, so after every step the test can ask of each: a word the server has not taken is in one place, once; a word it took is nowhere; and the boxes of one session are equal.
sessionGlobals();
const kept = new Map<string, string>();
Object.defineProperty(globalThis, "sessionStorage", { configurable: true, value: { getItem: (k: string) => kept.get(k) ?? null, setItem: (k: string, v: string) => void kept.set(k, v), removeItem: (k: string) => void kept.delete(k) } });
const { mountZen, real } = await import("../gui/zen.ts");
const { mountComposer } = await import("../gui/composer.ts");
const SEEDS = 150, STEPS = 40;

const settle = () => new Promise((done) => setImmediate(done));
/** mulberry32: the same day for the same seed. */
const dice = (seed: number) => () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
/** A browser puts the cursor at the end of a box whose text a script changed. */
function browserBox(box: El) {
	let value = box.value;
	Object.defineProperty(box, "value", { get: () => value, set: (next: string) => { if (next !== value) [value, box.selectionStart, box.selectionEnd] = [next, next.length, next.length]; } });
	return box;
}

const service = { state: "running", queued: 0, notices: [], parked: [], allyRuns: [], headless: true } as unknown as TowerService;
const tower = (id: string, label: string, key?: string) => ({ id, label, mark: "idle", tower: key ? { name: "tower", mark: "idle", key, control: true, subs: [], service } : null, tabs: [], outposts: [], outside: [] });
const head = { key: "sb-head", name: "head tower", mark: "idle", state: "running", service, asks: [] } as unknown as HeadUnit;
const unit = { name: "tower", control: true, live: true, mark: "idle" as const, online: true };

async function day(seed: number) {
	const roll = dice(seed), some = <T>(of: T[]): T | undefined => of[Math.floor(roll() * of.length)];
	page.body.replaceChildren();
	[page.focused, page.hidden, page.focus] = [undefined, false, true];
	kept.clear();
	const log: string[] = [], loose = new Set<string>(), taken = new Set<string>();
	let words = 0, posted = 0, woke = 0;
	const id = (name: string) => `${name}-${seed}`; // the page remembers what is on its way by key: each day has its own
	let [keyA, keyB] = [id("tA"), id("tB") as string | undefined];
	const word = (kind = "w") => `${kind}${String(++words).padStart(3, "0")};`, wordsIn = (text: string) => text.match(/[wqf]\d{3};/g) ?? [];
	/** What is on its way: each ends when the day says so, in any order. */
	const pending: { what: string; end(): void }[] = [];
	const post = (key: string) => (action: string, body: Record<string, unknown>) => new Promise<Answer>((done) => {
		const answer = (status: number, more: object = {}) => done({ ok: status < 400, status, body: (status < 400 ? more : { reason: "Not now." }) as Answer["body"] });
		if (action === "input") {
			const sent = wordsIn(String(body.text));
			posted++;
			for (const w of sent) assert.ok(!taken.has(w), `${w} was sent again after the server took it`);
			pending.push({ what: `answer ${key}`, end: () => { const status = some([200, 200, 409, 504])!; log.push(String(status)); if (status === 200) for (const w of sent) (loose.delete(w), taken.add(w)); answer(status); } });
		} else if (action === "dequeue") pending.push({ what: `queue ${key}`, end: () => { const back = roll() < 0.7 ? word("q") : undefined; if (back) loose.add(back); back ? answer(200, { text: back }) : answer(409); } });
		else answer(200);
	});
	const upload = () => new Promise<Answer>((done) => void pending.push({ what: "file", end: () => { const path = roll() < 0.8 ? word("f") : undefined; if (path) loose.add(path); done({ ok: Boolean(path), status: path ? 200 : 500, body: (path ? { path } : { reason: "The disk is full." }) as Answer["body"] }); } }));

	interface Box { key: string; box: El; root: El; take(): void }
	let boxes: Box[] = [];
	const live = () => (boxes = boxes.filter((b) => b.box.isConnected));
	const composer = (root: El, key: string, send: never, _upload: unknown, o: object) => {
		const c = mountComposer(root as never, key, send, upload, o);
		boxes.push({ key, box: browserBox(c.box as unknown as El), root, take: () => void c.takeQueue() });
		return c;
	};
	const zenRoot = new El("section");
	page.body.append(zenRoot);
	const z = mountZen(zenRoot as unknown as HTMLElement, {
		data: () => ({ older: async () => ({ items: [] }), latest: async () => ({ items: [] }), entry: async () => undefined }), recent: async () => [], post, label: (ws: string) => ws, online: () => true, remote: false,
		remind() {}, sound() {}, leave() {}, terminals: async () => ({}), watch() {}, start: () => undefined, still: () => false, random: () => 0, now: () => 1_000_000, later: () => () => {},
		fs: { doc: { addEventListener() {}, documentElement: {} }, standalone: () => false, touch: () => false, seen: { getItem: () => "1", setItem() {} }, later: () => () => {} },
	} as never, { ...real, composer, chat: async () => () => ({ apply() {}, setLive() {}, reveal() {}, box() {} }) } as never);
	const net = () => ({ bases: [tower(id("wA"), "Harbor", keyA), tower(id("wB"), "Orchard", keyB)], trust: [], head }) as unknown as Net, feed = () => z.net(alertsOf(net(), 0), net());
	feed();
	z.show();
	await settle();
	const strip = () => zenRoot.find((el) => el.classes.has("zen-head-box"))[0];
	const targets = () => zenRoot.find((el) => el.classes.has("target-btn") && !el.hidden && el.isConnected);
	const dash = (key: string) => { const root = new El("div"); page.body.append(root); composer(root, key, post(key) as never, undefined, {}).update(unit); };

	const step: Record<string, () => string | void> = {
		type: () => { const b = some(live()); if (!b || b.box.disabled) return; const w = word(); b.box.focus(); b.box.value += `${some(["", " ", "\n"])}${w}`; loose.add(w); b.box.bubble("input"); return `${b.key} ${w}`; },
		select: () => { const b = some(live()); if (!b) return; const ends = [0, ...[...b.box.value.matchAll(/;/g)].map((x) => x.index + 1)], [from, to] = [some(ends)!, some(ends)!]; b.box.focus(); [b.box.selectionStart, b.box.selectionEnd] = [Math.min(from, to), Math.max(from, to)]; return `${b.key} ${from}-${to}`; },
		enter: () => { const b = some(live()); if (!b) return; const before = posted; b.box.bubble("keydown", { key: "Enter" }); assert.ok(posted - before <= 1, "one Enter, one post at most"); return posted > before ? b.key : undefined; },
		end: () => { const p = some(pending); if (!p) return; pending.splice(pending.indexOf(p), 1); p.end(); return p.what; },
		attach: () => { const b = some(live()); if (!b) return; b.root.querySelector("form")!.bubble("drop", { dataTransfer: { files: [{ name: "a", size: 1 }] } }); return b.key; },
		take: () => { const b = some(live()); b?.take(); return b?.key; },
		pick: () => { const at = strip()?.isConnected ? strip() : undefined; if (at && targets().length === 0) z.key("talk"); const button = targets()[0]; if (!button) return; button.click(); const row = some(zenRoot.find((el) => el.classes.has("target-row") && (el.textContent.startsWith("Harbor") || el.textContent.startsWith("Orchard") || roll() < 0.2) && el.getAttribute("aria-selected") !== "true")); row ? row.click() : button.click(); return row?.textContent; },
		strip: () => { const box = strip(); if (!box?.isConnected || targets().length === 0) return; const w = word(); box.value += ` ${w}`; loose.add(w); box.bubble("input"); return w; },
		mount: () => { const key = some([keyA, keyB]); if (!key || live().filter((b) => !zenRoot.contains(b.box)).length > 2) return; dash(key); return key; },
		remove: () => { const b = some(live().filter((x) => !zenRoot.contains(x.box))); b?.root.remove(); return b?.key; },
		rekey: () => { keyB = roll() < 0.3 ? undefined : id(`tB${++woke}`); feed(); return String(keyB); },
		mode: () => (z.hide(), z.show(), " "),
		snapshot: () => (feed(), " "),
	};
	const often = ["type", "type", "type", "enter", "enter", "end", "end", "pick", "pick", "pick", "pick", ...Object.keys(step)];
	for (let i = 0; i < STEPS || pending.length; i++) { // then what is on its way ends
		let said: string | void = undefined, name = "";
		for (let tries = 0; !said && tries < 20; tries++) said = step[(name = i < STEPS ? some(often)! : "end")]!(); // a step with nothing to do gives way to another
		if (said) log.push(`${name} ${said}`);
		await settle();
		const by = new Map<string, string>([...kept].filter(([k]) => /^sb-draft:[^:]+$|^sb-draft:addr:[^:]+$/.test(k)).map(([k, v]) => [k.slice(9), v]));
		for (const b of live()) {
			assert.equal(b.box.value, by.get(b.key) ?? "", `the boxes and the store of ${b.key} hold one draft\nseed ${seed}: ${log.join(" · ")}`);
		}
		const there = [...by.values(), strip()?.value ?? ""].flatMap(wordsIn).sort();
		assert.deepEqual(there, [...loose].sort(), `each word not taken is there once, and no other\nseed ${seed}: ${log.join(" · ")}`);
	}
	return { posted, taken: taken.size };
}

test(`${SEEDS} random days at the boxes: no typed word is lost, no taken word comes back, one post for each Enter, and the boxes of a session are equal`, async () => {
	let posted = 0, taken = 0;
	const failed: string[] = [];
	const from = Number(process.env.SEED ?? 1), many = Number(process.env.SEEDS ?? SEEDS); // `SEED=51 SEEDS=1` plays one day again
	for (let seed = from; seed < from + many; seed++) await day(seed).then((d) => ((posted += d.posted), (taken += d.taken)), (e: Error) => failed.push(e.message));
	assert.deepEqual([failed.length, failed[0]], [0, undefined]);
	assert.ok(posted > many && taken > many, `the days really sent: ${posted} posts, ${taken} words taken`);
});

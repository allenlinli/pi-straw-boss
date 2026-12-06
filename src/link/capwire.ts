import { CanonError, cutBytes, dec, enc, readStr, str } from "./canon.ts";

// A standing main's move of a box's worker cap across devices (the boss's decision A2, 2026-12-06; capadjust.ts keeps it on the box). The controller sends `set` with the change from the box's base, the
// reason and the main's name; the box checks the sender (an attended member it trusts at `dispatch`, as for a remote stop) and answers `applied` with the cap now, or `refused` with why. A message rides
// the queued `tower` kind as its eighth field (kinds.ts), so straw-relay needs no new kind, and goes only to a device whose fresh `caps` list `cap.adjust`. Pure: the codec, no IO.

export const ADJUST_CAP = "cap.adjust";
const OPS = ["set", "applied", "refused"] as const;
export type AdjustWire = { id: string } & (
	| { op: "set"; delta: number; why: string; main: string }
	| { op: "applied"; value: number; base: number; delta: number }
	| { op: "refused"; why: string });
/** An adjust message the holder took: its team, its sender with its label, and the message. */
export interface AdjustIn { team: string; from: string; fromLabel: string; message: AdjustWire }
/** The server's side (server/capadjustops.ts): `take` answers a `set` that passed the holder's checks; `answered` gets a box's answer. With it the holder lists `cap.adjust`. */
export interface AdjustSink { take(m: AdjustIn): AdjustWire; answered(m: AdjustIn): void }

const HEX32 = /^[0-9a-f]{32}$/;
const line = (v: unknown, max: number) => (typeof v === "string" ? cutBytes(v.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, " "), max).trim() : "");
const hundredths = (v: unknown, lo: number, hi: number) => (typeof v === "number" && Number.isFinite(v) && v >= lo && v <= hi ? Math.round(v * 100) / 100 : undefined);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function encodeAdjust(m: AdjustWire): Buffer {
	if (!HEX32.test(m.id)) throw new RangeError("an adjust id is 32 lowercase hex digits");
	const body = m.op === "set" ? { delta: m.delta, why: line(m.why, 200), main: line(m.main, 120) } : m.op === "applied" ? { value: m.value, base: m.base, delta: m.delta } : { why: line(m.why, 400) };
	return enc(str(m.op), str(m.id), str(JSON.stringify(body)));
}
/** An adjust message read strictly: an op this build knows, an id, and its op's body with numbers in range; anything else throws CanonError. */
export function decodeAdjust(b: Uint8Array): AdjustWire {
	const [op, id, raw] = dec(b, 3).map((f) => readStr(f)) as [string, string, string];
	if (!(OPS as readonly string[]).includes(op)) throw new CanonError("an adjust op this build does not know");
	if (!HEX32.test(id)) throw new CanonError("an adjust id is 32 lowercase hex digits");
	let v: unknown;
	try { v = JSON.parse(raw); } catch { throw new CanonError("an adjust message's body is JSON"); }
	if (!isObject(v)) throw new CanonError("an adjust message's body is an object");
	if (op === "refused") return { id, op, why: line(v.why, 400) };
	if (op === "set") {
		const delta = hundredths(v.delta, -1000, 1000);
		if (delta === undefined) throw new CanonError("a set names its change in points");
		return { id, op, delta, why: line(v.why, 200), main: line(v.main, 120) };
	}
	const value = hundredths(v.value, 0, 1000), base = hundredths(v.base, 0, 1000), delta = hundredths(v.delta, -1000, 1000);
	if (value === undefined || base === undefined || delta === undefined) throw new CanonError("an applied answer names the cap, its base and the change");
	return { id, op: "applied", value, base, delta };
}

import { LIMITS } from "../link/kinds.ts";
import type { WaitsDeps } from "./linkwaits.ts";
import { waitQueue } from "./waitqueue.ts";

type Part = Parameters<WaitsDeps["send"]>[1] & { team: string };
interface Body { at: number; parts: Part[] }
const MAX = 128;
const destination = (p: Part) => `${p.team}/${p.device}`;

/** The wait queue's body lane. Unlike progress receipts, answers and notes must never be coalesced,
 * truncated or evicted by another wait. Old servers can still drain their unchanged receipt file. */
export function waitBodies(d: Pick<WaitsDeps, "slot" | "now" | "send" | "caps" | "log">, keepMs: number) {
	const q = waitQueue<Body>(d.slot, "waitanswers.json");
	const send = async (ws: string, part: Part) => {
		const needed = part.inReplyTo ? "tower-reply" : part.wait?.re ? "tower.note" : part.wait?.kind === "approval" ? "tower.approval" : part.wait ? "tower.wait" : undefined;
		if (needed && !d.caps(part.team, part.device).includes(needed)) return { ok: false, code: "no_caps", error: `no fresh ${needed} capability` };
		return d.send(ws, part).catch((e: Error) => ({ ok: false, code: undefined, error: e.message }));
	};
	return {
		async deliver(ws: string, parts: Part[]): Promise<{ ok: boolean; queued?: true; error?: string }> {
			if (parts.some(p => Buffer.byteLength(p.text) > LIMITS.towerText)) return { ok: false, error: "answer exceeds the Straw Link message limit" };
			const rows = q.read(ws), first = parts[0]!;
			if (rows.length >= MAX) return { ok: false, error: "wait answer queue is full; retry after a delivery" };
			if (!rows.some(r => destination(r.parts[0]!) === destination(first))) {
				while (parts.length) {
					const r = await send(ws, parts[0]!);
					if (!r.ok) {
						if (parts[0] === first && r.code !== "no_tower" && r.code !== "no_holder" && r.code !== "no_caps") return r;
						break;
					}
					parts = parts.slice(1);
				}
				if (!parts.length) return { ok: true };
			}
			q.write(ws, [...rows, { at: d.now(), parts }]);
			d.log("link-wait-answer-queued", { ws, device: first.device });
			return { ok: true, queued: true };
		},
		async drain(ws: string) {
			let rows = q.read(ws);
			const blocked = new Set<string>();
			let budget = 8;
			for (const row of [...rows]) {
				const part = row.parts[0]!, key = destination(part);
				if (d.now() - row.at >= keepMs) d.log("link-wait-answer-expired", { ws, device: part.device });
				else {
					if (blocked.has(key)) continue;
					while (row.parts.length) {
						if (!budget--) return;
						const result = await send(ws, row.parts[0]!);
						if (!result.ok) {
							blocked.add(key);
							// Move this peer's whole queue behind the others, preserving its order for the next sweep.
							rows = [...rows.filter(r => destination(r.parts[0]!) !== key), ...rows.filter(r => destination(r.parts[0]!) === key)];
							q.write(ws, rows);
							break;
						}
						row.parts.shift();
						if (row.parts.length) q.write(ws, rows);
					}
					if (row.parts.length) continue;
					d.log("link-wait-answer-sent", { ws, device: part.device });
				}
				rows.splice(rows.indexOf(row), 1);
				q.write(ws, rows);
			}
		},
	};
}

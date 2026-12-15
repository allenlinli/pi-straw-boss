import { waitBodies, type AnswerFailure } from "./waitbodies.ts";
import { waitQueue } from "./waitqueue.ts";
import { CLOSING_WAIT_STATES, waitOwner, type WaitWire, type WaitWireState } from "../link/kinds.ts";
import type { LinkWait, WaitsDeps } from "./linkwaits.ts";

interface Receipt { team: string; device: string; text: string; wait: WaitWire; at: number }
const MAX_ACKS = 128, BATCH = 8;

/** Only code-written receipts, not answer bodies. The router serializes writers. Keep the latest state per thread;
 * a crash after a send can replay it, which the raiser's state comparison makes a no-op. */
export function waitAcks(d: WaitsDeps, keepMs: number, notify: AnswerFailure) {
	const { read, write } = waitQueue<Receipt>(d.slot, "waitacks.json");
	const attempt = async (ws: string, row: Receipt) => {
		const { team, device, text, wait } = row;
		if (!d.caps(team, device).includes(wait.state === "held" ? "tower.held" : "tower.wait")) return { ok: false, error: "no fresh wait capability" };
		return d.send(ws, { team, device, text, wait }).catch((e: Error) => ({ ok: false, error: e.message }));
	};
	const send = async (ws: string, team: string, device: string, wait: WaitWire, text: string) => {
		const before = read(ws), rows = before.filter(r => r.team !== team || r.device !== device || r.wait.id !== wait.id);
		const row = { team, device, wait, text, at: d.now() }, result = await attempt(ws, row);
		if (result.ok) { if (rows.length !== before.length) write(ws, rows); return true; }
		// Receipt text is explanatory; a told receipt can list many standing mains. The structured fields carry the state.
		const added = { ...row, text: row.text.slice(0, 2048) };
		rows.push(added);
		if (rows.length > MAX_ACKS) {
			// Losing progress delays a board update; losing a closing receipt can leave the raiser waiting for days.
			const progress = rows.filter(r => !CLOSING_WAIT_STATES.has(r.wait.state));
			const old = (progress.length ? progress : rows).reduce((a, b) => a.at <= b.at ? a : b);
			d.log("link-wait-ack-evicted", { ws, wait: old.wait.id, state: old.wait.state, reason: "queue full" });
			if (old === added) return false; // the queue on disk already holds the 128 survivors
			rows.splice(rows.indexOf(old), 1);
		}
		write(ws, rows);
		d.log("link-wait-ack-queued", { ws, wait: wait.id, state: wait.state, error: String(result.error ?? "").slice(0, 160) });
		return true;
	};
	const bodies = waitBodies(d, keepMs, notify);
	return {
		send, deliver: bodies.deliver,
		withdraw(ws: string, w: LinkWait) {
			if (!w.wait) return;
			bodies.withdraw(ws, w.team, w.device, w.wait);
			const before = read(ws), rows = before.filter(r => r.team !== w.team || r.device !== w.device || r.wait.id !== w.wait);
			if (rows.length !== before.length) write(ws, rows);
		},
		async ack(ws: string, w: LinkWait, state: WaitWireState, text: string, owner = "") {
			if (w.wait && w.kind !== "notice") await send(ws, w.team, w.device, { id: w.wait, state, owner: waitOwner(owner), what: w.what, handle: "" }, text);
		},
		async drain(ws: string) {
			await bodies.drain(ws);
			const rows = read(ws);
			for (let i = 0, count = Math.min(BATCH, rows.length); i < count; i++) {
				const row = rows.shift()!;
				if (d.now() - row.at >= keepMs) d.log("link-wait-ack-expired", { ws, wait: row.wait.id, state: row.wait.state });
				else if (!(await attempt(ws, row)).ok) rows.push(row);
				else d.log("link-wait-ack-sent", { ws, wait: row.wait.id, state: row.wait.state });
				write(ws, rows);
			}
		},
	};
}

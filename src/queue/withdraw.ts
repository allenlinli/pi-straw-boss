import { readdirSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Ticket } from "../capqueue.ts";

const receipt = /^(q_[0-9a-f]{10})\.(\d{1,16})\.withdrawn$/;
const list = (dir: string): string[] => { try { return readdirSync(dir); } catch { return []; } };

/** A grant write that raced a withdrawal cannot bring that ticket back. Only the server clears receipts. */
export function activeFiles(dir: string): string[] {
	const names = list(dir), hidden = new Set(names.flatMap(n => { const m = receipt.exec(n); return m ? [`${m[1]}.json`] : []; }));
	return names.filter(n => n.endsWith(".json") && !hidden.has(n));
}

/** Rename the actual ticket, including a grant the server just wrote. The clock in the receipt records whether that grant was live at withdrawal, not at the next look. */
export function withdraw(dir: string, ticket: Ticket, at: number): Ticket | undefined {
	try { renameSync(join(dir, `${ticket.id}.json`), join(dir, `${ticket.id}.${at}.withdrawn`)); }
	catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
	return ticket;
}

export function reclaim(dir: string, transferable: (file: string, id: string, at: number) => boolean): number {
	let slots = 0;
	for (const name of list(dir)) {
		const m = receipt.exec(name);
		if (!m) continue;
		const id = m[1]!, at = Number(m[2]), original = `${id}.json`;
		// The grant can be in the receipt or in a write that recreated the original. These are the same ticket, never two places.
		if (transferable(name, id, at) || transferable(original, id, at)) slots++;
		rmSync(join(dir, original), { force: true });
		rmSync(join(dir, name)); // a crash may lose a replacement grant, never duplicate it
	}
	return slots;
}

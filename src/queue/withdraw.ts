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
		if (transferable(name, m[1]!, Number(m[2]))) slots++;
		rmSync(join(dir, `${m[1]}.json`), { force: true }); // discard any write made after the rename
		rmSync(join(dir, name)); // a crash may lose a replacement grant, never duplicate it
	}
	return slots;
}

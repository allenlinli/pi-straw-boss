import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { HeldWork } from "./factorywork.ts";

export interface Packet extends HeldWork {
	project: string;
	seatAt?: number;
	to?: string;
	note: string;
	move?: string;
	moveId?: string;
	accepted?: true;
}
export const packetFile = (dir: string, key: string) => join(dir, "factory-exits", `${key}.json`);
export function readPacket(file: string): Packet {
	return JSON.parse(readFileSync(file, "utf8"));
}
function* packets(dir: string) {
	let names: string[];
	try { names = readdirSync(join(dir, "factory-exits")); }
	catch (e) { if ((e as NodeJS.ErrnoException).code === "ENOENT") return; throw e; }
	for (const name of names) {
		if (!/^[a-f0-9-]{36}\.json$/.test(name)) continue;
		const key = name.slice(0, -5), file = packetFile(dir, key);
		let p: Packet;
		try { p = readPacket(file); } catch { continue; } // a damaged record cannot block every project
		if (p && typeof p.from === "string" && Array.isArray(p.tasks) && Array.isArray(p.ids) && Array.isArray(p.replies)) yield { key, file, p };
	}
}
/** A crash may leave an unfinished move or a receipt the sender still needs to acknowledge. */
export function interruptedExit(dir: string, from: string, project: string, seatAt?: number) {
	for (const row of packets(dir)) if (row.p.to && row.p.from === from && row.p.project === project && row.p.seatAt === seatAt) return row;
}
/** Priority comes from the lead's original snapshot, never from fields on a later copy of the move. */
export function factoryPrioritySource(dir: string, file: string, to: string): unknown[] | undefined {
	try {
		for (const { p } of packets(dir)) if (p.move === file && p.to === to) {
			if (p.accepted || !p.moveId) return [];
			const move = JSON.parse(readFileSync(file, "utf8"));
			return move?.kind === "todo/move-v1" && move.moveId === p.moveId && move.from === p.from && move.to === to ? p.tasks : [];
		}
	} catch { /* no readable factory proof; other sources keep their own checks */ }
	return undefined;
}

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { SESSION_ID } from "../workerslip.ts";
import { writeDurable } from "./towerstore.ts";

// Keep ask receipts so a retried pool push never opens a second worker.
const BOOK_FILE = "workers-opened.json", BOOK_MAX = 200;
const BOOK_KEEP_MS = 7 * 24 * 3600_000;
interface BookEntry { ask: string; main: string; at: number; prior?: string[] } // prior asks in books written before 0.135
function readBook(stateDir: string, now: number): BookEntry[] {
	try {
		const e = (JSON.parse(readFileSync(join(stateDir, BOOK_FILE), "utf8")) as { entries?: unknown }).entries;
		return (Array.isArray(e) ? e : []).filter((x): x is BookEntry => typeof x?.ask === "string" && typeof x.main === "string" && typeof x.at === "number" && now - x.at <= BOOK_KEEP_MS);
	} catch { return []; }
}
const writeBook = (stateDir: string, entries: BookEntry[]) => writeDurable(join(stateDir, BOOK_FILE), { entries: entries.slice(-BOOK_MAX) });

/** Include earlier asks recorded by older boxes when checking a repeat. */
export const bookOfAsk = (stateDir: string, now: number, ask: string) => readBook(stateDir, now).find((x) => x.ask === ask || x.prior?.includes(ask));
export function putBook(stateDir: string, now: number, entry: BookEntry): void {
	writeBook(stateDir, [...readBook(stateDir, now).filter((x) => x.main !== entry.main), entry]);
}

/** Retain the ask for seven days after completion, including long-running workers. */
export function renewBook(stateDir: string, now: number, main: string): void {
	const entries = readBook(stateDir, now), entry = entries.find((x) => x.main === main);
	if (entry) { entry.at = now; writeBook(stateDir, entries); }
}

export const sessionLine = (session: string) => (SESSION_ID.test(session) ? `\nSession: ${session}` : "");

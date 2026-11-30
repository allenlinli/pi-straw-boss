import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { CarFile, NoticeRecord } from "../train/cars.ts";
import { isObject } from "../train/spec.ts";
import { writePrivate } from "../trainboard.ts";
import type { TrainRecord } from "./carbook.ts";

// The saved copy of the server's book of cars (todo #189): `carbook/book.json` in the server's own folder (mode 700, the file 600), written whole by rename, so a restart keeps the tower's forwards, the cars' states and notices, and the trains the
// server opened. The file is sealed: an HMAC-SHA-256 of its content under a key in `carbook/seal.key` beside it (mode 600), made once. A file whose seal does not match, that is not this version's, or that cannot be read is refused whole, and the
// book starts empty. The seal is defense in depth, not proof (carbook.ts, the header): a process of the same user can read the key as it can the server's memory. What the book rests on is checked again at the load (carkeep.ts), and
// what fails those checks is dropped.

/** A forward as it is saved: the text the tower's code forwarded, from which the slips are read again at the load, and the stamp's two fields (the event and its sender). */
export interface SavedForward { fwd: string; from: string; to: string[]; text: string; at: number }
/** One life of a car: its key in the book (`<file name>` or `<file name>#<n>`), the car file, its notice record, and the forward its slip came in. */
export interface SavedLife { project: string; key: string; file: CarFile; notice?: NoticeRecord; sent: SavedForward }
export interface SavedBook { v: 1; savedAt: string; forwards: SavedForward[]; trains: TrainRecord[]; cars: SavedLife[] }
/** What the load found: the content under a matching seal, or why the file is refused; neither when there is no file. */
export interface Loaded { book?: unknown; refused?: string }
export interface BookStore { load(): Loaded; save(book: SavedBook): void }

const FOLDER = "carbook", MAX_BYTES = 32 * 1024 * 1024, LABEL = "sb-carbook v1\n", KEY_RE = /^[0-9a-f]{64}$/;
export const bookPath = (dir: string) => join(dir, FOLDER, "book.json");
export const keyPath = (dir: string) => join(dir, FOLDER, "seal.key");
const macOf = (key: string, text: string) => createHmac("sha256", key).update(LABEL).update(text).digest("hex");
const codeOf = (error: unknown) => String((error as { code?: unknown }).code ?? (error as Error).message).slice(0, 80);

/** The key, when the file is a plain file (no link) that holds one; undefined otherwise. */
function readKey(dir: string): string | undefined {
	try {
		if (!lstatSync(keyPath(dir)).isFile()) return undefined;
		const key = readFileSync(keyPath(dir), "utf8").trim();
		return KEY_RE.test(key) ? key : undefined;
	} catch { return undefined; }
}

/** The store of the server whose folder is `dir`. `load` never throws; `save` throws when the file cannot be written (the book logs it and keeps its memory). */
export function carStore(dir: string): BookStore {
	return {
		load(): Loaded {
			const path = bookPath(dir);
			let size: number;
			try {
				const st = lstatSync(path);
				if (!st.isFile()) return { refused: "it is not a plain file" };
				size = st.size;
			} catch (error) { return (error as { code?: unknown }).code === "ENOENT" ? {} : { refused: `it cannot be read (${codeOf(error)})` }; }
			if (size > MAX_BYTES) return { refused: `it holds ${size} bytes, more than ${MAX_BYTES}` };
			let outer: unknown;
			try { outer = JSON.parse(readFileSync(path, "utf8")); } catch (error) { return { refused: error instanceof SyntaxError ? "it is not JSON (corrupt)" : `it cannot be read (${codeOf(error)})` }; }
			if (!isObject(outer) || outer.v !== 1 || typeof outer.mac !== "string" || typeof outer.book !== "string") return { refused: "it is not a saved car book of this version (corrupt)" };
			const key = readKey(dir);
			if (!key) return { refused: "it has no seal key beside it" };
			const want = macOf(key, outer.book);
			if (!KEY_RE.test(outer.mac) || !timingSafeEqual(Buffer.from(outer.mac), Buffer.from(want))) return { refused: "its seal does not match its content (something other than this server wrote it)" };
			try { return { book: JSON.parse(outer.book) }; } catch { return { refused: "its sealed content is not JSON (corrupt)" }; }
		},
		save(book: SavedBook): void {
			let key = readKey(dir);
			if (!key) {
				key = randomBytes(32).toString("hex");
				writePrivate(keyPath(dir), `${key}\n`, dir);
			}
			const text = JSON.stringify(book);
			writePrivate(bookPath(dir), `${JSON.stringify({ v: 1, mac: macOf(key, text), book: text })}\n`, dir);
		},
	};
}

import { type BigIntStats, lstatSync, readFileSync } from "node:fs";

/** As in readCaps: an atomic replacement changes the inode, a same-length rewrite with a restored mtime changes ctime. */
export const stamp = (s: BigIntStats) => `${s.dev}:${s.ino}:${s.birthtimeNs}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;

/** Display inputs only, never a decision to act. Keep only the last reading's regular files.
 * A missing file, link or failed stat goes through the original reader (including its own errors and guards).
 * A racing replacement must not file a new reading under an old stamp. */
export function displayFiles<T>(keep: (value: T) => boolean = () => true) {
	interface Entry { stamp?: string; value: T }
	let latest = new Map<string, Entry>();
	return () => {
		const previous = latest, tick = new Map<string, Entry>();
		latest = tick;
		return (file: string, read: () => T, variant = ""): T => {
			const id = `${variant}\0${file}`, done = tick.get(id);
			if (done) return done.value;
			const key = fileStamp(file), old = previous.get(id);
			if (old && key && old.stamp === key) { tick.set(id, old); return old.value; }
			const value = read();
			tick.set(id, { stamp: key && keep(value) && fileStamp(file) === key ? key : undefined, value });
			return value;
		};
	};
}

/** The board's device, holds and topics share the raw JSON, not decisions about age or visibility. */
export function displayJson() {
	const files = displayFiles<unknown>();
	return () => {
		const get = files();
		return (file: string): unknown => {
			try {
				return get(file, () => {
					const raw = readFileSync(file, "utf8");
					try { return JSON.parse(raw); } catch { return undefined; }
				});
			} catch { return undefined; }
		};
	};
}

function fileStamp(file: string) {
	try {
		const s = lstatSync(file, { bigint: true, throwIfNoEntry: false });
		return s?.isFile() ? stamp(s) : undefined;
	} catch { return undefined; }
}

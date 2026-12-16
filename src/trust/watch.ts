import { lstat, lstatSync, watch } from "node:fs";

const POLL_MS = 100;

/** On macOS closing a directory FSWatcher can block the server for seconds. Trust files are
 * published by rename, so only the directory needs polling. Take the baseline before the
 * page reads: an asynchronous first stat could mistake a new request for the initial state. */
export function watchTrustDir(dir: string, poke: () => void): () => void {
	if (process.platform !== "darwin") {
		const watcher = watch(dir, () => poke());
		watcher.on("error", () => {});
		return () => watcher.close();
	}

	let previous = lstatSync(dir, { bigint: true, throwIfNoEntry: false });
	const check = () => lstat(dir, { bigint: true }, (error, stat) => {
		if (!timer) return; // The last page left while this stat was in flight.
		timer = setTimeout(check, POLL_MS).unref();
		if (error && error.code !== "ENOENT") return;
		const current = error ? undefined : stat;
		if (previous?.ino === current?.ino && previous?.mtimeNs === current?.mtimeNs && previous?.size === current?.size) return;
		previous = current;
		poke();
	});
	let timer: NodeJS.Timeout | undefined = setTimeout(check, POLL_MS).unref();
	return () => { clearTimeout(timer); timer = undefined; };
}

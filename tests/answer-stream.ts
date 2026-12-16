import http from "node:http";
import type { Net, Unit } from "../src/net.ts";

// /events can send a cached net before its first fresh reading. Stay attached until the requested state arrives.
export function waitForSnapshot<T>(url: string, what: string, select: (net: Net) => T | undefined): Promise<T> {
	return new Promise((resolve, reject) => {
		const deadline = performance.now() + 3000;
		let res: http.IncomingMessage | undefined, buffer = "", done = false;
		const req = http.get(`${url}events`, (response) => {
			if (done) return response.destroy();
			res = response;
			res.once("error", fail).once("end", closed).once("close", closed);
			if (res.statusCode !== 200) return fail(new Error(`HTTP ${res.statusCode} waiting for ${what}`));
			res.setEncoding("utf8").on("data", read);
		});
		const timer = setTimeout(timeout, Math.ceil(deadline - performance.now()));
		req.once("error", fail).once("close", closed);

		function stop() {
			if (done) return false;
			done = true;
			clearTimeout(timer);
			res?.off("data", read).destroy();
			req.destroy();
			return true;
		}
		function fail(error: unknown) { if (stop()) reject(error); }
		function closed() { fail(new Error(`Stream closed waiting for ${what}`)); }
		function timeout() { fail(new Error(`Timed out waiting for ${what}`)); }
		function read(chunk: string) {
			const blocks = (buffer + chunk).split("\n\n");
			buffer = blocks.pop()!;
			try {
				for (const block of blocks) {
					if (performance.now() >= deadline) return timeout();
					if (block.startsWith("event: problem\n")) return fail(new Error(`GUI reported a problem waiting for ${what}`));
					if (!block.startsWith("data: ")) continue; // hello, ping and other named events
					const value = select(JSON.parse(block.slice(6)) as Net);
					if (performance.now() >= deadline) return timeout();
					if (value !== undefined && stop()) return resolve(value);
				}
			} catch (error) { fail(error); }
		}
	});
}

export const unitB = (n: Net) => n.bases.flatMap((x) => x.tabs.flatMap((t) => t.units)).find((u) => u.key === "B");

export function waitForB(url: string, what: string, matches: (b: Unit) => unknown = () => true) {
	return waitForSnapshot(url, what, (net) => {
		const b = unitB(net);
		return b && matches(b) ? b : undefined;
	});
}

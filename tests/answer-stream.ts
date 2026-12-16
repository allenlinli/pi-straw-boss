import http from "node:http";
import type { Net, Unit } from "../src/net.ts";
import { until } from "./fakes.ts";

export const snapshot = (url: string) =>
	new Promise<Net>((resolve, reject) => {
		const req = http.get(`${url}events`, (res) => {
			let buffer = "";
			res.setEncoding("utf8").on("data", (chunk: string) => {
				buffer += chunk;
				// The first plain message: named events (hello) come before it.
				const block = buffer.split("\n\n").slice(0, -1).find((b) => !b.startsWith("event: "));
				if (block) (req.destroy(), resolve(JSON.parse(block.slice(6)) as Net));
			});
		});
		req.on("error", reject);
	});

export const unitB = (n: Net) => n.bases.flatMap((x) => x.tabs.flatMap((t) => t.units)).find((u) => u.key === "B") as Unit | undefined;

export async function waitForB(url: string, what: string, matches: (b: Unit | undefined) => unknown) {
	let seen: Unit | undefined;
	await until(async () => matches(seen = unitB(await snapshot(url))), what);
	return seen;
}

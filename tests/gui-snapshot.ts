import { get } from "node:http";
import type { Net } from "../src/net.ts";
import type { ServerWorld } from "./server-world.ts";

/** The first snapshot the GUI of a running server streams, as a page gets it. */
export const firstSnapshot = (w: ServerWorld) => new Promise<Net>((resolve, reject) => {
	const { port, token } = w.record()!.gui!;
	const req = get(`http://127.0.0.1:${port}/${token}/events`, (res) => {
		let buffer = "";
		res.setEncoding("utf8").on("data", (chunk: string) => {
			buffer += chunk;
			const data = buffer.split("\n\n").slice(0, -1).filter((x) => !/^event: (?!net$)/m.test(x)).map((x) => /^data: (.*)$/m.exec(x)?.[1]).find(Boolean);
			if (data) (req.destroy(), resolve(JSON.parse(data) as Net));
		});
	});
	req.on("error", reject);
});

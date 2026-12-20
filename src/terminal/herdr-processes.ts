import { type HerdrCall, type HerdrRun, result } from "../herdr.ts";
import type { ProcessFacts, ReadProcesses } from "./process-facts.ts";

/** Existing compositions supply run. A terminal can supply the narrower observation directly. */
export interface ProcessSource {
	run: HerdrRun;
	readProcesses?: ReadProcesses;
}

interface Reply { process_info?: ProcessFacts }
type Envelope = "required" | "optional";
const args = (pane: string) => ["pane", "process-info", "--pane", pane];
const unpack = (reply: Reply | undefined, envelope: Envelope) => envelope === "required" ? reply!.process_info : reply?.process_info;

/** Keep request rejection separate from decoding: a catch after then would hide both. */
function reader<T>(request: (pane: string) => Promise<T>, decode: (value: T) => ProcessFacts | undefined): ReadProcesses {
	async function read(pane: string, tolerate: boolean) {
		try {
			return decode(await request(pane));
		} catch (error) {
			if (!tolerate) throw error;
			return undefined;
		}
	}
	return (pane, failure) => failure === "missing-on-rejection"
		? request(pane).then(decode, () => undefined)
		: read(pane, failure === "missing-on-error");
}

/** Raw CLI reads keep JSON.parse errors. A missing result is not a missing field for every caller. */
export function processReader({ run, readProcesses }: ProcessSource, envelope: Envelope = "optional"): ReadProcesses {
	return readProcesses ?? reader((pane) => run(args(pane)), (text) => unpack(JSON.parse(text).result, envelope));
}

/** The listing clients use result()'s command-specific invalid-JSON diagnostic, not JSON.parse's. */
export async function resultProcesses(run: HerdrRun, pane: string, envelope: Envelope): Promise<ProcessFacts | undefined> {
	return unpack(await result(run, args(pane)), envelope);
}

/** The socket already returns the contents of result. Never fall back to the CLI. */
export function socketProcessReader(call: HerdrCall): ReadProcesses {
	return reader((pane) => call("pane.process_info", { pane_id: pane }), (reply) => unpack(reply as Reply | undefined, "optional"));
}

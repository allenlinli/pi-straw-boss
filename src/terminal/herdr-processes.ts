import type { HerdrRun } from "../herdrmodel.ts";
import type { ProcessFacts, ReadProcesses } from "./process-facts.ts";

/** Existing compositions supply run. A terminal can supply the narrower observation directly. */
export interface ProcessSource {
	run: HerdrRun;
	readProcesses?: ReadProcesses;
}

const decode = (text: string) => (JSON.parse(text) as { result?: { process_info?: ProcessFacts } }).result?.process_info;

/** One call per observation. Keep the reply intact: the consumers use different PID tests. */
export function processReader({ run, readProcesses }: ProcessSource): ReadProcesses {
	return readProcesses ?? ((pane, failure) => {
		const args = ["pane", "process-info", "--pane", pane];
		// Only a rejected command is missing here. A throw in decode must still reject the read.
		if (failure === "missing-on-rejection") return run(args).then(decode, () => undefined);
		return read(run, args, failure === "missing-on-error");
	});
}

async function read(run: HerdrRun, args: string[], tolerate: boolean) {
	try {
		return decode(await run(args));
	} catch (error) {
		if (!tolerate) throw error;
		return undefined;
	}
}

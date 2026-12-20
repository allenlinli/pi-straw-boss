import { type HerdrRun, result } from "../herdr.ts";
import type { TerminalOperations } from "./operations.ts";

/** Keep the supplied transport: creates and splits read a result, closes send once and don't parse stdout. */
export function herdrOperations(source: HerdrRun | { run: HerdrRun }): TerminalOperations {
	const reply = (args: string[]) => result(typeof source === "function" ? source : source.run, args);
	const send = (args: string[]) => typeof source === "function" ? source(args) : source.run(args);
	return {
		async createWorkspace(cwd, label) {
			const made = await reply(["workspace", "create", "--cwd", cwd, "--label", label, "--no-focus"]);
			// A missing tab or root pane must still fail where the caller reads it, not before its cleanup block.
			return {
				workspace: made.workspace.workspace_id,
				get tab() { return made.tab.tab_id; },
				get pane() { return made.root_pane.pane_id; },
			};
		},
		closeWorkspace: workspace => send(["workspace", "close", workspace]),
		async splitPane(lead, cwd) {
			const made = await reply(["pane", "split", lead, "--direction", "right", "--cwd", cwd, "--no-focus"]);
			return made.pane.pane_id;
		},
		closePane: pane => send(["pane", "close", pane]),
	};
}

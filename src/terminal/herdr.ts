import { type HerdrRun, result } from "../herdr.ts";
import type { BatchCloseOperations, MemberOperations, TerminalOperations } from "./operations.ts";

const member = ["--env", "STRAW_BOSS_ROLE=member"] as const;

/** Keep the supplied transport: creates and splits read a result, closes send once and don't parse stdout. */
export function herdrOperations(source: HerdrRun | { run: HerdrRun }): TerminalOperations & MemberOperations & BatchCloseOperations {
	const reply = (args: string[]) => result(typeof source === "function" ? source : source.run, args);
	const send = (args: string[]) => typeof source === "function" ? source(args) : source.run(args);
	const create = (cwd: string, label: string, ...env: string[]) => reply(["workspace", "create", "--cwd", cwd, "--label", label, "--no-focus", ...env]);
	const split = async (lead: string, cwd: string, ...env: string[]): Promise<string> => {
		const made = await reply(["pane", "split", lead, "--direction", "right", "--cwd", cwd, "--no-focus", ...env]);
		return made.pane.pane_id;
	};
	return {
		async createWorkspace(cwd, label) {
			const made = await create(cwd, label);
			// A missing tab or root pane must still fail where the caller reads it, not before its cleanup block.
			return {
				workspace: made.workspace.workspace_id,
				get tab() { return made.tab.tab_id; },
				get pane() { return made.root_pane.pane_id; },
			};
		},
		async createMemberWorkspace(cwd, label) {
			const made = await create(cwd, label, ...member);
			// The page needs all three identifiers before it records or starts the member.
			return { workspace: made.workspace.workspace_id, pane: made.root_pane.pane_id, tab: made.tab.tab_id, label: made.workspace.label };
		},
		closeWorkspace: workspace => send(["workspace", "close", workspace]),
		closeTab: tab => send(["tab", "close", tab]),
		splitPane: (lead, cwd) => split(lead, cwd),
		splitMemberPane: (lead, cwd) => split(lead, cwd, ...member),
		closePane: pane => send(["pane", "close", pane]),
	};
}

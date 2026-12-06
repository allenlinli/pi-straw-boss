// Copied from pi-herdr-agents f1590cb (MIT, Copyright (c) 2026 Giuseppe Rodriguez); see NOTICE.md.
import { placement, withPlacement } from "./placement-queue.ts";
import { isNonEmptyString } from "@weihung1017/maestro/core/config/type-guards";
import { Deadline } from "@weihung1017/maestro/core/deadline";
import {
	herdrExec,
	herdrExecAsync,
	HERDR_PLACEMENT_TIMEOUT_MS,
	parseHerdrJson,
} from "./herdr-cli.ts";
import { getHerdrCurrentPaneInfo, mutate, agentsTabs } from "./herdr-tabs.ts";

export function readHerdrScreen(surface: string, lines = 50): string {
	// `visible` is reliable for freshly created panes where herdr's `recent`
	// scrollback may not be populated yet.
	return herdrExec([
		"pane",
		"read",
		surface,
		"--source",
		"visible",
		"--lines",
		String(lines),
	]);
}

export async function readHerdrScreenAsync(
	surface: string,
	lines = 50,
): Promise<string> {
	return herdrExecAsync([
		"pane",
		"read",
		surface,
		"--source",
		"visible",
		"--lines",
		String(lines),
	]);
}

export async function sendHerdrCommand(
	surface: string,
	command: string,
): Promise<void> {
	// Dispatch is a mutation, not a best-effort cosmetic operation.
	await mutate(
		["pane", "run", surface, command],
		Deadline.after(10_000),
		{ kind: "command-dispatch", surfaceId: surface },
		(output) => {
			// `pane run` can succeed with no stdout. mutate invokes this parser
			// only after a timely successful exit, never for partial/error output.
			if (output.trim() === "") return;
			const response = parseHerdrJson(output);
			if (
				(!isNonEmptyString(response?.result?.type) &&
					response?.result?.ok !== true) ||
				response.error
			)
				throw new Error(`Unexpected herdr pane run output: ${output}`);
		},
	);
}

export async function sendHerdrKeys(
	surface: string,
	keys: string,
): Promise<void> {
	await herdrExecAsync(["pane", "send-keys", surface, keys]);
}

export function sendHerdrEscape(surface: string): Promise<void> {
	return sendHerdrKeys(surface, "Escape");
}

export async function closeHerdrSurface(surface: string): Promise<void> {
	await withPlacement(
		Deadline.after(HERDR_PLACEMENT_TIMEOUT_MS),
		undefined,
		async () => {
			if (
				placement.retained.has(surface) ||
				[...agentsTabs.values()].some(
					(owned) => owned.retainedPaneId === surface,
				)
			)
				return;
			// Never close a whole tab: user-added panes must survive.
			await herdrExecAsync(["pane", "close", surface]);
			for (const owned of agentsTabs.values()) owned.panes.delete(surface);
		},
	);
}

export async function renameHerdrTab(title: string): Promise<void> {
	const { tab_id: tabId } = await getHerdrCurrentPaneInfo();
	await herdrExecAsync(["tab", "rename", tabId, title]);
}

export async function renameHerdrWorkspace(title: string): Promise<void> {
	const { workspace_id: workspaceId } = await getHerdrCurrentPaneInfo();
	await herdrExecAsync(["workspace", "rename", workspaceId, title]);
}

export async function focusHerdrWorkspace(workspaceId: string): Promise<void> {
	await herdrExecAsync(["workspace", "focus", workspaceId]);
}

// Copied from pi-herdr-agents f1590cb (MIT, Copyright (c) 2026 Giuseppe Rodriguez); see NOTICE.md.
import { mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	buildScriptLaunchCommand,
	classifyPaneShell,
	type PaneShell,
	type ScriptShellResolver,
} from "@weihung1017/maestro/core/script-launch";
import { shellQuote } from "@weihung1017/maestro/core/shell";
import {
	closeHerdrSurface,
	focusHerdrWorkspace,
	readHerdrScreen,
	readHerdrScreenAsync,
	renameHerdrTab,
	renameHerdrWorkspace,
	sendHerdrCommand,
	sendHerdrEscape,
} from "./herdr.ts";
import {
	createHerdrSurface,
	createHerdrGroupedSurface,
	createHerdrSurfaceSplit,
} from "./herdr-tabs.ts";
import { createHerdrWorktree } from "./herdr-worktree.ts";
import {
	getHerdrPaneProcessInfoAsync,
	waitForHerdrShellReady,
	isProcessAlive,
	inspectHerdrPane,
	listHerdrPanes,
	waitForHerdrPaneAbsence,
	waitForProcessesExit,
	type HerdrPaneProcessInfo,
} from "./herdr-pane.ts";
import { isHerdrAvailable } from "./herdr-cli.ts";

export type PaneId = string;
export type SplitDirection = "right" | "down";
export type { HerdrWorktreeSurface } from "./herdr-worktree.ts";

const SETUP_HINT = "Start pi inside herdr (`herdr`, then run `pi`).";

export function isTerminalAvailable(): boolean {
	return isHerdrAvailable();
}

export function terminalSetupHint(): string {
	return SETUP_HINT;
}

function assertTerminalAvailable(): void {
	if (!isTerminalAvailable())
		throw new Error(`herdr is not available. ${SETUP_HINT}`);
}

export { shellQuote };

/** Create a new herdr tab and return its root pane ID. */
export function createSubagentPane(
	name: string,
	cwd?: string,
): Promise<PaneId> {
	assertTerminalAvailable();
	return createHerdrSurface(name, cwd);
}

/** Place a child in an owned Agents tab in the target checkout's workspace. */
export function createGroupedSubagentPane(
	name: string,
	cwd: string,
	maxPerTab: number,
	direction: SplitDirection,
): Promise<PaneId> {
	assertTerminalAvailable();
	return createHerdrGroupedSurface(name, cwd, maxPerTab, direction);
}

/** Create a Git worktree in its own herdr workspace and return its root surface. */
export function createSubagentWorktree(
	name: string,
	cwd: string,
	branch: string,
	base: string,
): Promise<import("./herdr-worktree.ts").HerdrWorktreeSurface> {
	assertTerminalAvailable();
	return createHerdrWorktree(name, cwd, branch, base);
}

/** Split the current herdr pane and return the child pane ID. */
export function splitCurrentPane(
	name: string,
	direction: SplitDirection,
	cwd?: string,
	config?: import("@weihung1017/maestro/core/config/pane-config").PaneConfig,
): Promise<PaneId> {
	assertTerminalAvailable();
	return createHerdrSurfaceSplit(name, direction, cwd, undefined, config);
}

export function renameCurrentTab(title: string): Promise<void> {
	assertTerminalAvailable();
	return renameHerdrTab(title);
}

export function renameCurrentWorkspace(title: string): Promise<void> {
	assertTerminalAvailable();
	return renameHerdrWorkspace(title);
}

export function focusWorkspace(workspaceId: string): Promise<void> {
	assertTerminalAvailable();
	return focusHerdrWorkspace(workspaceId);
}

export function runInPane(paneId: PaneId, command: string): Promise<void> {
	assertTerminalAvailable();
	return sendHerdrCommand(paneId, command);
}

export function interruptPane(paneId: PaneId): Promise<void> {
	assertTerminalAvailable();
	return sendHerdrEscape(paneId);
}

/**
 * The shell a Windows pane runs: the `foreground_processes` entry whose pid is
 * `shell_pid` in `herdr pane process-info`, by `name` (or `argv0`) only.
 * Unknown shells and failed lookups are `undefined`.
 */
async function detectPaneShell(paneId: PaneId): Promise<PaneShell | undefined> {
	let info: HerdrPaneProcessInfo;
	try {
		info = await getHerdrPaneProcessInfoAsync(paneId);
	} catch {
		return undefined;
	}
	const shell = info.foregroundProcesses.find(
		(process) => process.pid === info.shellPid,
	);
	return classifyPaneShell(shell?.name ?? shell?.argv0);
}

/** The launch script: bash, the preamble, the line to run first, then the command. */
export function scriptText(command: string, options?: { scriptPreamble?: string | undefined; before?: string | undefined }): string {
	const scriptLines = ["#!/bin/bash"];
	if (options?.scriptPreamble)
		scriptLines.push(options.scriptPreamble.trimEnd());
	if (options?.before) scriptLines.push(options.before);
	scriptLines.push(command);
	return `${scriptLines.join("\n")}\n`;
}

export async function runScriptInPane(
	paneId: PaneId,
	command: string,
	options?: {
		scriptPath?: string;
		scriptPreamble?: string;
		/** Resolves the absolute bash path used on Windows; unused elsewhere. */
		resolveShell?: ScriptShellResolver | undefined;
		/** Defaults to the host platform; injected by tests. */
		platform?: NodeJS.Platform | undefined;
		/** A line run before the command (sb: a worker's lower priority, workernice.ts). */
		before?: string | undefined;
	},
): Promise<string> {
	const scriptPath =
		options?.scriptPath ??
		join(
			tmpdir(),
			"pi-herdr-subagent-scripts",
			`cmd-${Date.now()}-${Math.random().toString(16).slice(2, 8)}.sh`,
		);
	const platform = options?.platform ?? process.platform;
	// Build before touching the filesystem so a missing bash dispatches nothing.
	const launch = buildScriptLaunchCommand({
		scriptPath,
		platform,
		paneShell: platform === "win32" ? await detectPaneShell(paneId) : undefined,
		resolveShell: options?.resolveShell,
	});
	mkdirSync(dirname(scriptPath), { recursive: true });

	writeFileSync(scriptPath, scriptText(command, options), { mode: 0o755 });

	await runInPane(paneId, launch);
	return scriptPath;
}

export function readPane(paneId: PaneId, lines = 50): string {
	assertTerminalAvailable();
	return readHerdrScreen(paneId, lines);
}

export async function readPaneAsync(
	paneId: PaneId,
	lines = 50,
): Promise<string> {
	assertTerminalAvailable();
	return readHerdrScreenAsync(paneId, lines);
}

export type {
	PaneInspection,
	SurfaceAgentStatus as HerdrAgentStatus,
} from "@weihung1017/maestro/core/types";

export async function listPanes(): Promise<
	import("./herdr-pane.ts").HerdrPaneListEntry[] | null
> {
	assertTerminalAvailable();
	return listHerdrPanes();
}

export async function inspectPane(
	paneId: PaneId,
): Promise<import("@weihung1017/maestro/core/types").PaneInspection> {
	assertTerminalAvailable();
	const result = await inspectHerdrPane(paneId);
	if (result.kind === "present") {
		return { ...result, observedAt: Date.now() };
	}
	return result;
}

export function closePane(paneId: PaneId): Promise<void> {
	assertTerminalAvailable();
	return closeHerdrSurface(paneId);
}

export type { HerdrPaneProcessInfo };

export function getPaneProcessInfo(
	paneId: PaneId,
): Promise<HerdrPaneProcessInfo> {
	assertTerminalAvailable();
	return getHerdrPaneProcessInfoAsync(paneId);
}

export async function waitForShellReady(
	paneId: PaneId,
	options?: { timeoutMs?: number; intervalMs?: number; signal?: AbortSignal },
): Promise<void> {
	assertTerminalAvailable();
	return waitForHerdrShellReady(paneId, options);
}

export async function waitForPaneAbsence(
	paneId: PaneId,
	options?: { timeoutMs?: number; intervalMs?: number },
): Promise<boolean> {
	assertTerminalAvailable();
	return waitForHerdrPaneAbsence(paneId, options);
}

export { isProcessAlive, waitForProcessesExit };

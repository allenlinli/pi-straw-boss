// Copied from pi-herdr-agents f1590cb (MIT, Copyright (c) 2026 Giuseppe Rodriguez); see NOTICE.md. Split from herdr.ts.
import {
	isBoolean,
	isFiniteNumber,
	isNonEmptyString,
	isPlainObject,
} from "@weihung1017/maestro/core/config/type-guards";
import {
	isCompletePrimaryWorkspaceClaim,
	type OpenedPrimaryWorkspaceReport,
	type PrimaryWorkspaceClaim,
	type ReleasedPrimaryWorkspaceClaim,
} from "@weihung1017/maestro/core/opened-primary-workspace";
import {
	realpathWithoutOpening,
} from "@weihung1017/maestro/core/realpath-without-opening";
import { herdrExecAsync, parseHerdrJson } from "./herdr-cli.ts";

/** Each launch snapshot: `worktree list` before and after create, and the opened workspace's `pane list`. */
export const OPENED_PRIMARY_SNAPSHOT_TIMEOUT_MS = 3_000;
export const OPENED_PRIMARY_SNAPSHOT_CALLS = 3;
/** Snapshot wall time if every read runs to its timeout; the event loop stays responsive. */
export const OPENED_PRIMARY_SNAPSHOT_WORST_CASE_MS =
	OPENED_PRIMARY_SNAPSHOT_CALLS * OPENED_PRIMARY_SNAPSHOT_TIMEOUT_MS;

/** Each asynchronous removal read: `worktree list`, `workspace get`, `pane list`. */
export const OPENED_PRIMARY_REPORT_TIMEOUT_MS = 3_000;
export const OPENED_PRIMARY_REPORT_CALLS = 3;
/** Wall time added to a removal if every read runs to its timeout; the event loop is not blocked. */
export const OPENED_PRIMARY_REPORT_WORST_CASE_MS =
	OPENED_PRIMARY_REPORT_CALLS * OPENED_PRIMARY_REPORT_TIMEOUT_MS;

interface HerdrWorktreeSource {
	repoKey?: string;
	checkoutPath?: string;
	primaryWorkspaceId?: string;
}

type SnapshotPhase = "before create" | "after create" | "opened workspace";

export function snapshotFailure(
	phase: SnapshotPhase,
	error: any,
	diagnostics: string[],
): void {
	diagnostics.push(
		`Primary workspace snapshot (${phase}) failed: ${error instanceof Error ? error.message : String(error)}`,
	);
}

function parseHerdrWorktreeSource(output: string): HerdrWorktreeSource {
	const parsed = parseHerdrJson(output);
	if (parsed?.result?.type !== "worktree_list") {
		throw new Error("Unexpected herdr worktree list output");
	}
	const source = parsed.result.source;
	const info: HerdrWorktreeSource = {};
	if (!isPlainObject(source)) return info;
	if (isNonEmptyString(source.repo_key)) info.repoKey = source.repo_key;
	if (isNonEmptyString(source.source_checkout_path))
		info.checkoutPath = source.source_checkout_path;
	if (isNonEmptyString(source.source_workspace_id))
		info.primaryWorkspaceId = source.source_workspace_id;
	return info;
}

export async function readHerdrWorktreeSource(
	cwd: string,
	timeout: number,
	phase: SnapshotPhase,
	diagnostics: string[],
): Promise<HerdrWorktreeSource | undefined> {
	try {
		return parseHerdrWorktreeSource(
			await herdrExecAsync(["worktree", "list", "--cwd", cwd], timeout),
		);
	} catch (error) {
		snapshotFailure(phase, error, diagnostics);
		return undefined;
	}
}

interface ClaimedPane {
	paneId: string;
	terminalId?: string;
	cwd?: string;
	foregroundCwd?: string;
}

function parseClaimedPanes(output: string, workspaceId: string): ClaimedPane[] {
	const parsed = parseHerdrJson(output);
	if (
		parsed?.result?.type !== "pane_list" ||
		!Array.isArray(parsed.result.panes)
	) {
		throw new Error("Unexpected herdr pane list output");
	}
	const panes: ClaimedPane[] = [];
	for (const pane of parsed.result.panes) {
		if (!isPlainObject(pane) || pane.workspace_id !== workspaceId) continue;
		if (!isNonEmptyString(pane.pane_id)) continue;
		const record: ClaimedPane = { paneId: pane.pane_id };
		if (isNonEmptyString(pane.terminal_id))
			record.terminalId = pane.terminal_id;
		if (isNonEmptyString(pane.cwd)) record.cwd = pane.cwd;
		if (isNonEmptyString(pane.foreground_cwd))
			record.foregroundCwd = pane.foreground_cwd;
		panes.push(record);
	}
	return panes;
}

async function readPrimaryTerminalId(
	workspaceId: string,
	timeout: number,
	diagnostics: string[],
): Promise<string | undefined> {
	try {
		const panes = parseClaimedPanes(
			await herdrExecAsync(
				["pane", "list", "--workspace", workspaceId],
				timeout,
			),
			workspaceId,
		);
		return panes.length === 1 ? panes[0].terminalId : undefined;
	} catch (error) {
		snapshotFailure("opened workspace", error, diagnostics);
		return undefined;
	}
}

export async function openedPrimaryClaim(
	source: HerdrWorktreeSource | undefined,
	timeout: number,
	diagnostics: string[],
): Promise<PrimaryWorkspaceClaim | undefined> {
	if (!source?.primaryWorkspaceId || !source.repoKey || !source.checkoutPath)
		return undefined;
	const terminalId = await readPrimaryTerminalId(
		source.primaryWorkspaceId,
		timeout,
		diagnostics,
	);
	if (!terminalId) return undefined;
	const claim: PrimaryWorkspaceClaim = {
		workspaceId: source.primaryWorkspaceId,
		repoKey: source.repoKey,
		terminalId,
		checkoutPath: source.checkoutPath,
	};
	return isCompletePrimaryWorkspaceClaim(claim) ? claim : undefined;
}

interface DecodedPrimaryWorkspace {
	label?: string;
	focused?: boolean;
	tabCount?: number;
	linked?: boolean;
	repoKey?: string;
	repoName?: string;
}

function decodePrimaryWorkspace(
	value: any,
): DecodedPrimaryWorkspace | undefined {
	if (!isPlainObject(value)) return undefined;
	const decoded: DecodedPrimaryWorkspace = {};
	if (isNonEmptyString(value.label)) decoded.label = value.label;
	if (isBoolean(value.focused)) decoded.focused = value.focused;
	if (isFiniteNumber(value.tab_count)) decoded.tabCount = value.tab_count;
	if (!isPlainObject(value.worktree)) return decoded;
	if (isBoolean(value.worktree.is_linked_worktree))
		decoded.linked = value.worktree.is_linked_worktree;
	if (isNonEmptyString(value.worktree.repo_key))
		decoded.repoKey = value.worktree.repo_key;
	if (isNonEmptyString(value.worktree.repo_name))
		decoded.repoName = value.worktree.repo_name;
	return decoded;
}

function workspaceLooksUntouched(
	workspace: DecodedPrimaryWorkspace | undefined,
	repoKey: string,
): boolean {
	return (
		workspace?.label !== undefined &&
		workspace.repoName !== undefined &&
		workspace.label === workspace.repoName &&
		workspace.focused === false &&
		workspace.tabCount === 1 &&
		workspace.linked === false &&
		workspace.repoKey === repoKey
	);
}

/**
 * Any open workspace in the listing other than the primary's own principal
 * row blocks the note, including rows whose linked flag is missing.
 */
function otherWorkspaceIsOpen(listing: string, primaryId: string): boolean {
	const worktrees = parseHerdrJson(listing)?.result?.worktrees;
	if (!Array.isArray(worktrees)) return true;
	return worktrees.some((row) => {
		if (!isPlainObject(row)) return true;
		const open = row.open_workspace_id;
		if (open === undefined || open === null) return false;
		return !(open === primaryId && row.is_linked_worktree === false);
	});
}

function sameCheckoutPath(left: string, right: string): boolean {
	if (left === right) return true;
	try {
		return realpathWithoutOpening(left) === realpathWithoutOpening(right);
	} catch {
		return false;
	}
}

function releaseClaim(
	claim: PrimaryWorkspaceClaim,
): ReleasedPrimaryWorkspaceClaim {
	return {
		workspaceId: claim.workspaceId,
		repoKey: claim.repoKey,
		terminalId: claim.terminalId,
	};
}

interface PrimaryInspection {
	release: ReleasedPrimaryWorkspaceClaim[];
	matched?: PrimaryWorkspaceClaim;
}

async function inspectOpenedPrimary(
	workspaceId: string,
	repoKey: string,
	named: readonly PrimaryWorkspaceClaim[],
): Promise<PrimaryInspection> {
	const decoded = decodePrimaryWorkspace(
		parseHerdrJson(
			await herdrExecAsync(
				["workspace", "get", workspaceId],
				OPENED_PRIMARY_REPORT_TIMEOUT_MS,
			),
		)?.result?.workspace,
	);
	if (!workspaceLooksUntouched(decoded, repoKey)) return { release: [] };
	const panes = parseClaimedPanes(
		await herdrExecAsync(
			["pane", "list", "--workspace", workspaceId],
			OPENED_PRIMARY_REPORT_TIMEOUT_MS,
		),
		workspaceId,
	);
	if (panes.length !== 1) return { release: [] };
	const pane = panes[0];
	const matched = pane.terminalId
		? named.find((claim) => claim.terminalId === pane.terminalId)
		: undefined;
	if (!matched) return { release: named.map(releaseClaim) };
	const stale = named.filter((claim) => claim !== matched).map(releaseClaim);
	if (
		!pane.cwd ||
		!pane.foregroundCwd ||
		!sameCheckoutPath(pane.cwd, matched.checkoutPath) ||
		!sameCheckoutPath(pane.foregroundCwd, matched.checkoutPath)
	)
		return { release: stale };
	return { release: stale, matched };
}

export function openedPrimaryWorkspaceNote(workspaceId: string): string {
	return `${workspaceId} appears to have been opened by worktree creation; if you haven't used it, close it with herdr workspace close ${workspaceId}`;
}

/**
 * Suggest closing a primary workspace this process recorded at worktree
 * creation when it still looks untouched. Never closes the workspace. At most
 * three asynchronous reads, each bounded by OPENED_PRIMARY_REPORT_TIMEOUT_MS,
 * all taken after the checkout is removed and immediately before the note.
 * Returns undefined when no claim applies to the source Herdr reports.
 */
export async function reportOpenedPrimaryWorkspace(
	cwd: string,
	claims: readonly PrimaryWorkspaceClaim[],
): Promise<OpenedPrimaryWorkspaceReport | undefined> {
	const complete = claims.filter(isCompletePrimaryWorkspaceClaim);
	if (!complete.length) return undefined;
	const listing = await herdrExecAsync(
		["worktree", "list", "--cwd", cwd],
		OPENED_PRIMARY_REPORT_TIMEOUT_MS,
	);
	const source = parseHerdrWorktreeSource(listing);
	if (!source.repoKey) return undefined;
	const repoKey = source.repoKey;
	const own = complete.filter((claim) => claim.repoKey === repoKey);
	if (!own.length) return undefined;
	const id = source.primaryWorkspaceId;
	const elsewhere = own
		.filter((claim) => claim.workspaceId !== id)
		.map(releaseClaim);
	const named = own.filter((claim) => claim.workspaceId === id);
	if (!id || !named.length || otherWorkspaceIsOpen(listing, id))
		return { repoKey, releasedClaims: elsewhere };
	const inspection = await inspectOpenedPrimary(id, repoKey, named);
	if (!inspection.matched)
		return { repoKey, releasedClaims: [...elsewhere, ...inspection.release] };
	return {
		note: openedPrimaryWorkspaceNote(id),
		repoKey,
		releasedClaims: [
			...elsewhere,
			...inspection.release,
			releaseClaim(inspection.matched),
		],
	};
}

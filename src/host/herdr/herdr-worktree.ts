// Copied from pi-herdr-agents f1590cb (MIT, Copyright (c) 2026 Giuseppe Rodriguez); see NOTICE.md. Split from herdr.ts.
import { placement, withPlacement } from "./placement-queue.ts";
import { isPlainObject, isString } from "@weihung1017/maestro/core/config/type-guards";
import { Deadline } from "@weihung1017/maestro/core/deadline";
import {
	rememberOpenedPrimaryWorkspace,
} from "@weihung1017/maestro/core/opened-primary-workspace";
import {
	AcquisitionUncertainError,
	isAcquisitionUncertainError,
	WorktreeProvisioningError,
	type AcquisitionControl,
} from "@weihung1017/maestro/core/surface-provider";
import {
	herdrExecAsync,
	HERDR_WORKTREE_TIMEOUT_MS,
	HERDR_RECONCILE_TIMEOUT_MS,
	HERDR_COSMETIC_TIMEOUT_MS,
	parseHerdrJson,
} from "./herdr-cli.ts";
import {
	OPENED_PRIMARY_SNAPSHOT_TIMEOUT_MS,
	snapshotFailure,
	readHerdrWorktreeSource,
	openedPrimaryClaim,
} from "./herdr-primary.ts";
import { mutate, agentsTabs, placementPanes } from "./herdr-tabs.ts";

export interface HerdrWorktreeSurface {
	path: string;
	branch: string;
	workspaceId: string;
	paneId: string;
	/** Primary-workspace snapshot failures; the launch still succeeds. */
	diagnostics?: string[];
}

function extractHerdrWorktree(output: string): HerdrWorktreeSurface {
	const parsed = parseHerdrJson(output);
	const result = parsed?.result;
	if (
		result?.type !== "worktree_created" ||
		!isString(result.workspace?.workspace_id) ||
		!result.workspace.workspace_id ||
		!isString(result.root_pane?.pane_id) ||
		!result.root_pane.pane_id ||
		!isString(result.worktree?.path) ||
		!result.worktree.path ||
		!isString(result.worktree.branch) ||
		!result.worktree.branch
	) {
		throw new Error(
			`Unexpected herdr worktree create output: ${output.trim() || "(empty)"}`,
		);
	}
	return {
		path: result.worktree.path,
		branch: result.worktree.branch,
		workspaceId: result.workspace.workspace_id,
		paneId: result.root_pane.pane_id,
	};
}

function buildWorktreeCreateArgs(
	name: string,
	cwd: string,
	branch: string,
	base: string,
): string[] {
	return [
		"worktree",
		"create",
		"--cwd",
		cwd,
		"--branch",
		branch,
		"--base",
		base,
		"--label",
		name,
		"--no-focus",
	];
}

/** Worktree records returned by `herdr worktree list`. */
export interface HerdrWorktreeInfo {
	/** Empty for a detached HEAD, matching cleanup's Git inspection. */
	branch: string;
	path: string;
	label?: string;
	workspaceId?: string;
	isLinkedWorktree: boolean;
}

export class HerdrWorktreeCreateError extends WorktreeProvisioningError {
	constructor(
		message: string,
		recoveredWorktree: Pick<
			HerdrWorktreeInfo,
			"path" | "branch" | "workspaceId"
		>,
	) {
		super(message, recoveredWorktree);
		this.name = "HerdrWorktreeCreateError";
	}
}

export function parseHerdrWorktreeList(output: string): HerdrWorktreeInfo[] {
	const parsed = parseHerdrJson(output);
	const worktrees = parsed?.result?.worktrees;
	if (parsed?.result?.type !== "worktree_list" || !Array.isArray(worktrees)) {
		throw new Error("Unexpected herdr worktree list output");
	}
	return worktrees.map((worktree) => {
		if (
			!isPlainObject(worktree) ||
			!isString(worktree.path) ||
			(!isString(worktree.branch) &&
				!(worktree.branch === undefined && worktree.is_detached === true))
		) {
			throw new Error("Unexpected herdr worktree list entry");
		}
		const info: HerdrWorktreeInfo = {
			branch: isString(worktree.branch) ? worktree.branch : "",
			path: worktree.path,
			isLinkedWorktree: worktree.is_linked_worktree === true,
		};
		if (isString(worktree.label)) info.label = worktree.label;
		if (isString(worktree.open_workspace_id))
			info.workspaceId = worktree.open_workspace_id;
		return info;
	});
}

export function buildWorktreeRemoveArgs(workspaceId: string): string[] {
	return ["worktree", "remove", "--workspace", workspaceId];
}

export async function removeHerdrWorktree(
	workspaceId: string,
	timeout?: number,
): Promise<void> {
	await herdrExecAsync(buildWorktreeRemoveArgs(workspaceId), timeout);
}

export async function listHerdrWorktrees(
	cwd?: string,
	timeout?: number,
): Promise<HerdrWorktreeInfo[]> {
	const args = ["worktree", "list"];
	if (cwd) args.push("--cwd", cwd);
	return parseHerdrWorktreeList(await herdrExecAsync(args, timeout));
}

function parseHerdrPaneList(output: string, workspaceId: string): string[] {
	const parsed = parseHerdrJson(output);
	if (
		parsed?.result?.type !== "pane_list" ||
		!Array.isArray(parsed.result.panes)
	) {
		throw new Error("Unexpected herdr pane list output");
	}
	const panes: Array<{ workspace_id?: unknown; pane_id?: unknown }> =
		parsed.result.panes;
	return panes
		.filter((pane) => pane.workspace_id === workspaceId)
		.map((pane) => pane.pane_id)
		.filter(isString);
}

async function recoverHerdrWorktree(
	cwd: string,
	branch: string,
): Promise<HerdrWorktreeSurface | HerdrWorktreeInfo | undefined> {
	const deadline = Deadline.after(HERDR_RECONCILE_TIMEOUT_MS);
	const matches = (
		await listHerdrWorktrees(cwd, deadline.cappedAt(3_000).remainingMs())
	).filter((worktree) => worktree.branch === branch);
	if (matches.length !== 1) return undefined;
	const worktree = matches[0];
	if (!worktree.workspaceId) return worktree;
	const panes = parseHerdrPaneList(
		await herdrExecAsync(
			["pane", "list", "--workspace", worktree.workspaceId],
			deadline.cappedAt(3_000).remainingMs(),
		),
		worktree.workspaceId,
	);
	if (panes.length !== 1) return worktree;
	return {
		path: worktree.path,
		branch: worktree.branch,
		workspaceId: worktree.workspaceId,
		paneId: panes[0],
	};
}

async function retainWorktreeTab(
	worktree: HerdrWorktreeSurface,
	output: string,
	diagnostics: string[],
	deadline: Deadline,
): Promise<void> {
	// Protect the root before the first await, independently of optional grouping.
	placement.retained.add(worktree.paneId);
	try {
		const tabId = await withPlacement(deadline, undefined, async () => {
			const returned = parseHerdrJson(output)?.result?.tab?.tab_id;
			const id =
				isString(returned) && returned
					? returned
					: (await placementPanes(deadline.remainingMs())).find(
							(pane) =>
								pane.pane_id === worktree.paneId &&
								pane.workspace_id === worktree.workspaceId,
						)?.tab_id;
			if (id) {
				const owned = agentsTabs.get(id) ?? {
					workspaceId: worktree.workspaceId,
					panes: new Set<string>(),
				};
				owned.panes.add(worktree.paneId);
				owned.retainedPaneId = worktree.paneId;
				agentsTabs.set(id, owned);
			}
			return id;
		});
		if (tabId) {
			try {
				await herdrExecAsync(
					["tab", "rename", tabId, "Agents"],
					deadline.cappedAt(HERDR_COSMETIC_TIMEOUT_MS).remainingMs(),
				);
			} catch {
				/* cosmetic */
			}
		}
	} catch (error) {
		diagnostics.push(
			`Retained worktree grouping unavailable: ${String(error)}`,
		);
	}
}

function withDiagnostics(
	worktree: HerdrWorktreeSurface,
	diagnostics: string[],
): HerdrWorktreeSurface {
	return diagnostics.length ? { ...worktree, diagnostics } : worktree;
}

export async function createHerdrWorktree(
	name: string,
	cwd: string,
	branch: string,
	base: string,
	snapshotTimeoutMs = OPENED_PRIMARY_SNAPSHOT_TIMEOUT_MS,
	control?: AcquisitionControl,
): Promise<HerdrWorktreeSurface> {
	const deadline = Deadline.after(HERDR_WORKTREE_TIMEOUT_MS);
	const diagnostics: string[] = [];
	const before = await readHerdrWorktreeSource(
		cwd,
		deadline.cappedAt(snapshotTimeoutMs).remainingMs(),
		"before create",
		diagnostics,
	);
	let created: { worktree: HerdrWorktreeSurface; output: string };
	try {
		created = await mutate(
			buildWorktreeCreateArgs(name, cwd, branch, base),
			deadline,
			{ kind: "worktree-create", sourceCwd: cwd, branch },
			(output) => {
				const worktree = extractHerdrWorktree(output);
				if (worktree.branch !== branch)
					throw new Error("Herdr returned a different worktree branch");
				return { worktree, output };
			},
			control?.signal,
		);
	} catch (error) {
		if (!isAcquisitionUncertainError(error)) throw error;
		let recovered: HerdrWorktreeSurface | HerdrWorktreeInfo | undefined;
		try {
			recovered = await recoverHerdrWorktree(cwd, branch);
		} catch {
			/* original error remains authoritative */
		}
		if (recovered && "paneId" in recovered)
			placement.retained.add(recovered.paneId);
		// Reconciliation is retention evidence, never permission for late Pi dispatch.
		throw new AcquisitionUncertainError(
			`${error.message}${recovered ? `; recovery evidence (not permission to relaunch): ${JSON.stringify(recovered)}` : ""}`,
			{
				kind: "worktree-create",
				sourceCwd: cwd,
				branch,
				recovered:
					error.uncertainty.kind === "worktree-create"
						? (error.uncertainty.recovered ?? recovered)
						: recovered,
			},
			{ cause: error },
		);
	}
	placement.retained.add(created.worktree.paneId);
	try {
		const after =
			before && !before.primaryWorkspaceId
				? await readHerdrWorktreeSource(
						cwd,
						deadline.cappedAt(snapshotTimeoutMs).remainingMs(),
						"after create",
						diagnostics,
					)
				: undefined;
		const claim = await openedPrimaryClaim(
			after,
			deadline.cappedAt(snapshotTimeoutMs).remainingMs(),
			diagnostics,
		);
		if (claim) rememberOpenedPrimaryWorkspace(claim);
	} catch (error) {
		snapshotFailure("after create", error, diagnostics);
	}
	await retainWorktreeTab(
		created.worktree,
		created.output,
		diagnostics,
		deadline,
	);
	return withDiagnostics(created.worktree, diagnostics);
}

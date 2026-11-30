// Copied from pi-herdr-agents f1590cb (MIT, Copyright (c) 2026 Giuseppe Rodriguez); see NOTICE.md.
import {
	DEFAULT_MIN_SPLIT_COLS,
	parsePaneConfig,
} from "@nubl/maestro/core/config/pane-config";
import { canSplitParent } from "./split-capacity.ts";
import { placement, withPlacement } from "./placement-queue.ts";
import { resolve, relative, isAbsolute, sep } from "node:path";
import {
	isNonEmptyString,
	isPlainObject,
	isString,
} from "@nubl/maestro/core/config/type-guards";
import { Deadline } from "@nubl/maestro/core/deadline";
import {
	rememberOpenedPrimaryWorkspace,
} from "@nubl/maestro/core/opened-primary-workspace";
import {
	realpathWithoutOpening,
} from "@nubl/maestro/core/realpath-without-opening";
import {
	AcquisitionUncertainError,
	isAcquisitionUncertainError,
	WorktreeProvisioningError,
	type AcquisitionControl,
	type RecoveredWorktreeProvisioning,
	type UncertainAcquisition,
} from "@nubl/maestro/core/surface-provider";
import {
	herdrExec,
	herdrExecAsync,
	HerdrClientError,
	HERDR_PLACEMENT_TIMEOUT_MS,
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

function extractHerdrPaneId(output: string, context: string): string {
	const parsed = parseHerdrJson(output);
	const paneId = parsed?.result?.pane?.pane_id;
	if (!isString(paneId) || !paneId) {
		throw new Error(
			`Unexpected herdr ${context} output: ${output.trim() || "(empty)"}`,
		);
	}
	return paneId;
}

function extractHerdrRootPaneId(output: string, context: string): string {
	const parsed = parseHerdrJson(output);
	const paneId = parsed?.result?.root_pane?.pane_id;
	if (!isString(paneId) || !paneId) {
		throw new Error(
			`Unexpected herdr ${context} output: ${output.trim() || "(empty)"}`,
		);
	}
	return paneId;
}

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

function buildCurrentPaneArgs(): string[] {
	return ["pane", "current", "--current"];
}

interface HerdrCurrentPaneInfo {
	pane_id: string;
	tab_id: string;
	workspace_id: string;
	/** Directories the caller pane reports; absent when Herdr omits them. */
	cwds: string[];
}

async function getHerdrCurrentPaneInfo(
	timeout?: number,
): Promise<HerdrCurrentPaneInfo> {
	// Inherited IDs go stale after a pane moves. Herdr resolves the calling
	// terminal's original identity to its live pane, tab, and workspace.
	const output = await herdrExecAsync(buildCurrentPaneArgs(), timeout);
	const parsed = parseHerdrJson(output);
	const pane = parsed?.result?.pane;
	if (
		!isString(pane?.pane_id) ||
		!isString(pane?.tab_id) ||
		!isString(pane?.workspace_id)
	) {
		throw new Error(
			`Unexpected herdr pane current output: ${output.trim() || "(empty)"}`,
		);
	}
	return {
		pane_id: pane.pane_id,
		tab_id: pane.tab_id,
		workspace_id: pane.workspace_id,
		cwds: [pane.cwd, pane.foreground_cwd].filter(isNonEmptyString),
	};
}

function buildTabCreateArgs(
	name: string,
	cwd: string,
	workspaceId: string,
): string[] {
	return [
		"tab",
		"create",
		"--workspace",
		workspaceId,
		"--label",
		name,
		"--cwd",
		cwd,
		"--no-focus",
	];
}

function buildPaneSplitArgs(
	parentPaneId: string,
	direction: "right" | "down",
	cwd: string,
): string[] {
	return [
		"pane",
		"split",
		parentPaneId,
		"--direction",
		direction,
		"--no-focus",
		"--cwd",
		cwd,
	];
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

async function mutate<T>(
	args: string[],
	deadline: Deadline,
	uncertainty: UncertainAcquisition,
	parse: (output: string) => T,
	signal?: AbortSignal,
): Promise<T> {
	signal?.throwIfAborted();
	const timeout = deadline.remainingMs();
	let output: string | undefined;
	try {
		output = await herdrExecAsync(args, timeout);
		return parse(output);
	} catch (error) {
		if (error instanceof HerdrClientError) {
			if (error.kind === "not-spawned") throw error;
			output ??= error.stdout;
		}
		// Untimely/partial receipts can name retained resources, never authorize
		// late dispatch, adoption by label, or automatic deletion.
		const result = parseHerdrJson(output ?? "")?.result;
		const paneId = result?.root_pane?.pane_id ?? result?.pane?.pane_id;
		if (uncertainty.kind === "surface-create" && isNonEmptyString(paneId))
			uncertainty = { ...uncertainty, observedSurfaceId: paneId };
		if (
			uncertainty.kind === "worktree-create" &&
			isNonEmptyString(result?.worktree?.path) &&
			isNonEmptyString(result?.worktree?.branch)
		) {
			const recovered: RecoveredWorktreeProvisioning = {
				path: result.worktree.path,
				branch: result.worktree.branch,
			};
			if (isNonEmptyString(result.workspace?.workspace_id))
				recovered.workspaceId = result.workspace.workspace_id;
			if (isNonEmptyString(paneId)) {
				recovered.paneId = paneId;
				placement.retained.add(paneId);
			}
			uncertainty = { ...uncertainty, recovered };
		}
		throw new AcquisitionUncertainError(
			`Herdr acquisition uncertain; no fallback is safe. Observed acquisition: ${JSON.stringify(uncertainty)}. ${error instanceof Error ? error.message : String(error)}`,
			uncertainty,
			{ cause: error },
		);
	}
}

async function renamePane(paneId: string, name: string): Promise<void> {
	try {
		await herdrExecAsync(
			["pane", "rename", paneId, name],
			HERDR_COSMETIC_TIMEOUT_MS,
		);
	} catch {
		/* cosmetic; never lose returned ownership */
	}
}

export async function createHerdrSurface(
	name: string,
	cwd = process.cwd(),
	control?: AcquisitionControl,
): Promise<string> {
	const deadline = Deadline.after(HERDR_PLACEMENT_TIMEOUT_MS);
	const paneId = await withPlacement(deadline, control?.signal, async () => {
		const { workspace_id: workspaceId } = await getHerdrCurrentPaneInfo(
			deadline.remainingMs(),
		);
		return mutate(
			buildTabCreateArgs(name, cwd, workspaceId),
			deadline,
			{ kind: "surface-create", placement: "tab", workspaceId },
			(output) => extractHerdrRootPaneId(output, "tab create"),
			control?.signal,
		);
	});
	await renamePane(paneId, name);
	return paneId;
}

interface OwnedAgentsTab {
	workspaceId: string;
	panes: Set<string>;
	retainedPaneId?: string;
	/** An unproven split may still consume capacity; never reuse this tab. */
	uncertainSplit?: AcquisitionUncertainError;
}

// In-memory ownership survives /reload, not process restart. Separate parent
// processes never adopt tabs by label or share a capacity reservation.
const agentsTabsKey = Symbol.for("pi-herdr-subagents:agents-tabs");
// SAFETY: this extension alone writes this process-local symbol.
const placementGlobal = globalThis as typeof globalThis & {
	[agentsTabsKey]?: Map<string, OwnedAgentsTab>;
};
const agentsTabs = (placementGlobal[agentsTabsKey] ??= new Map<
	string,
	OwnedAgentsTab
>());

function canonicalPath(path: string): string {
	try {
		return realpathWithoutOpening(path);
	} catch {
		return resolve(path);
	}
}

function containsCwd(root: string, cwd: string): boolean {
	const child = relative(root, cwd);
	return (
		child === "" ||
		(child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child))
	);
}

async function placementPanes(timeout?: number): Promise<
	Array<{
		pane_id: string;
		tab_id: string;
		workspace_id: string;
	}>
> {
	const parsed = parseHerdrJson(
		await herdrExecAsync(["pane", "list"], timeout),
	);
	const panes = parsed?.result?.panes;
	if (
		parsed?.result?.type !== "pane_list" ||
		!Array.isArray(panes) ||
		panes.some(
			(pane) =>
				!isString(pane?.pane_id) ||
				!isString(pane?.tab_id) ||
				!isString(pane?.workspace_id),
		)
	) {
		throw new Error("Unexpected herdr pane list output for placement");
	}
	return panes;
}

/**
 * Pick the workspace for a grouped child. The longest checkout containing the
 * child's cwd is the project's home. The caller stays put when it is that
 * workspace or is itself working inside that checkout, so a pane in an
 * unbound workspace keeps its children beside it; only a different project
 * moves the child. No matching checkout means the caller's workspace.
 */
function chooseGroupedWorkspace(
	callerWorkspace: string,
	callerCwds: readonly string[],
	target: string,
	workspaces: ReadonlyArray<{ workspaceId: string; checkoutPath?: string }>,
): string {
	let match: { workspaceId: string; checkoutPath: string } | undefined;
	for (const { workspaceId, checkoutPath } of workspaces) {
		if (!checkoutPath || !containsCwd(checkoutPath, target)) continue;
		if (
			!match ||
			checkoutPath.length > match.checkoutPath.length ||
			(checkoutPath.length === match.checkoutPath.length &&
				workspaceId === callerWorkspace)
		) {
			match = { workspaceId, checkoutPath };
		}
	}
	if (!match || match.workspaceId === callerWorkspace) return callerWorkspace;
	const matchedCheckout = match.checkoutPath;
	return callerCwds.some((callerCwd) =>
		containsCwd(matchedCheckout, canonicalPath(callerCwd)),
	)
		? callerWorkspace
		: match.workspaceId;
}

export async function createHerdrGroupedSurface(
	name: string,
	cwd: string,
	maxPerTab: number,
	direction: "right" | "down",
	control?: AcquisitionControl,
	deadline = Deadline.after(HERDR_PLACEMENT_TIMEOUT_MS),
	protectCallerTab = false,
): Promise<string> {
	const acquired = await withPlacement(deadline, control?.signal, async () => {
		const caller = await getHerdrCurrentPaneInfo(deadline.remainingMs());
		const callerWorkspace = caller.workspace_id;
		const parsed = parseHerdrJson(
			await herdrExecAsync(["workspace", "list"], deadline.remainingMs()),
		);
		const workspaces = parsed?.result?.workspaces;
		if (
			parsed?.result?.type !== "workspace_list" ||
			!Array.isArray(workspaces)
		) {
			throw new Error("Unexpected herdr workspace list output for placement");
		}
		const panes = await placementPanes(deadline.remainingMs());
		const workspaceId = chooseGroupedWorkspace(
			callerWorkspace,
			caller.cwds,
			canonicalPath(cwd),
			workspaces.map((workspace) => {
				if (!isString(workspace?.workspace_id))
					throw new Error("Unexpected herdr workspace identity");
				// Herdr exposes checkout ownership, but no stable non-Git workspace
				// root. A shell's incidental cwd is not a workspace association.
				const checkout = workspace.worktree?.checkout_path;
				return {
					workspaceId: workspace.workspace_id,
					checkoutPath: isString(checkout)
						? canonicalPath(checkout)
						: undefined,
				};
			}),
		);

		// Only inspect/create/record holds the reload-shared placement reservation.
		let paneId: string | undefined;
		for (const [tabId, owned] of agentsTabs) {
			if (
				owned.workspaceId !== workspaceId ||
				owned.uncertainSplit ||
				(protectCallerTab && tabId === caller.tab_id)
			)
				continue;
			const live = panes.filter(
				(pane) => pane.tab_id === tabId && pane.workspace_id === workspaceId,
			);
			if (live.length === 0) {
				agentsTabs.delete(tabId);
				continue;
			}
			if (live.length >= maxPerTab) continue;
			// The tab ID remains ours even when only user-added panes survive.
			const anchor =
				live.find((pane) => owned.panes.has(pane.pane_id)) ?? live[0];
			try {
				paneId = await mutate(
					buildPaneSplitArgs(anchor.pane_id, direction, cwd),
					deadline,
					{
						kind: "surface-create",
						placement: "split",
						workspaceId,
						anchorSurfaceId: anchor.pane_id,
					},
					(output) => extractHerdrPaneId(output, "pane split"),
					control?.signal,
				);
			} catch (error) {
				if (isAcquisitionUncertainError(error)) owned.uncertainSplit = error;
				throw error;
			}
			owned.panes.add(paneId);
			break;
		}
		if (!paneId) {
			const count = [...agentsTabs.values()].filter(
				(tab) => tab.workspaceId === workspaceId,
			).length;
			const label = count === 0 ? "Agents" : `Agents ${count + 1}`;
			const created = await mutate(
				buildTabCreateArgs(label, cwd, workspaceId),
				deadline,
				{ kind: "surface-create", placement: "tab", workspaceId },
				(output) => ({
					paneId: extractHerdrRootPaneId(output, "tab create"),
					tabId: parseHerdrJson(output)?.result?.tab?.tab_id,
				}),
				control?.signal,
			);
			paneId = created.paneId;
			// A known pane remains owned even when optional grouping metadata is absent.
			if (isString(created.tabId) && created.tabId)
				agentsTabs.set(created.tabId, {
					workspaceId,
					panes: new Set([paneId]),
				});
		}
		return paneId;
	});
	await renamePane(acquired, name);
	return acquired;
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

export async function createHerdrSurfaceSplit(
	name: string,
	direction: "right" | "down",
	cwd = process.cwd(),
	control?: AcquisitionControl,
	config = parsePaneConfig({}),
): Promise<string> {
	const deadline = Deadline.after(HERDR_PLACEMENT_TIMEOUT_MS);
	const paneId = await withPlacement(deadline, control?.signal, async () => {
		const parentPaneId = process.env.HERDR_PANE_ID;
		if (!parentPaneId && direction === "down")
			throw new Error("HERDR_PANE_ID not set");
		if (
			!parentPaneId ||
			!(await canSplitParent(
				parentPaneId,
				direction,
				config.minSplitCols ?? DEFAULT_MIN_SPLIT_COLS,
				deadline.remainingMs(),
			))
		)
			return undefined;
		return mutate(
			buildPaneSplitArgs(parentPaneId, direction, cwd),
			deadline,
			{
				kind: "surface-create",
				placement: "split",
				anchorSurfaceId: parentPaneId,
			},
			(output) => extractHerdrPaneId(output, "pane split"),
			control?.signal,
		);
	});
	if (!paneId)
		return createHerdrGroupedSurface(
			name,
			cwd,
			config.maxPerTab,
			direction,
			control,
			deadline,
			true,
		);
	await renamePane(paneId, name);
	return paneId;
}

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

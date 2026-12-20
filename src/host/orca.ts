import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { buildScriptLaunchCommand } from "@weihung1017/maestro/core/script-launch";
import { shellQuote } from "@weihung1017/maestro/core/shell";
import { AcquisitionUncertainError, type CreateSurfaceOptions, type SurfaceInfo, type SurfaceProvider } from "@weihung1017/maestro/core/surface-provider";
import type { PaneInspection, SurfaceHandle } from "@weihung1017/maestro/core/types";
import { scriptText } from "./herdr/terminal.ts";
import { OrcaNetLinks } from "./orca-net-links.ts";
import { LaunchPolicy, type LaunchScript } from "./launch-policy.ts";
import { close, currentTerminals, orcaContext, place, send, terminals, waitForGraph, type OrcaContext, type OrcaInventory, type OrcaTerminal } from "./orca-cli.ts";

interface Split {
	terminal: OrcaTerminal;
	cwd: string;
	started: boolean;
	closing: boolean;
}

// A raw handle is never a Maestro id. Only this owner's splits can be used, and only once for input.
export class OrcaProvider extends LaunchPolicy implements SurfaceProvider {
	readonly name = "orca";
	readonly #context: OrcaContext;
	readonly #links = new OrcaNetLinks();
	readonly stopLinks = this.#links.stop;
	#parent?: OrcaTerminal;
	readonly #maxPerTab: number;
	#placement = Promise.resolve();
	readonly #owned = new Map<string, Split | null>(); // null: observed absent; never revive on handle reuse

	constructor(context: OrcaContext, maxPerTab: number) {
		super({});
		this.#context = context;
		this.#maxPerTab = maxPerTab;
	}

	#verifyParent(list: OrcaInventory): OrcaTerminal {
		const context = orcaContext();
		if (!context || context.handle !== this.#context.handle || context.worktreeId !== this.#context.worktreeId)
			throw new Error("Orca context changed; restart Pi in its original pane");
		const parent = list.live(context.handle);
		if (parent.worktreeId !== context.worktreeId || (this.#parent && !list.present(this.#parent)))
			throw new Error("Orca parent does not match this session");
		return this.#parent ??= parent;
	}

	#inventory(timeoutMs?: number) {
		return terminals(timeoutMs).then(this.#links.observer());
	}

	isAvailable(): boolean {
		try { this.#verifyParent(this.#links.observer()(currentTerminals())); return true; } catch { return false; }
	}
	setupHint(): string { return "Orca needs its CLI on PATH and a verifiable local terminal and worktree. Restart Pi in that pane."; }

	// Serialize only placement. Concurrent launches must see earlier splits before choosing an anchor.
	protected placeSurface(opts: CreateSurfaceOptions): Promise<string> {
		const placed = this.#placement.then(() => this.#place(opts));
		this.#placement = placed.then(() => {}, () => {});
		return placed;
	}

	#anchor(list: OrcaInventory, parent: OrcaTerminal): OrcaTerminal | undefined {
		let candidate = list.count(parent.tabId) < this.#maxPerTab ? parent : undefined;
		for (const [id, owned] of this.#owned) {
			if (!owned) continue;
			const { terminal } = owned;
			try { if (!this.#observe(id, list)) continue; }
			catch { continue; } // Stale or unverifiable splits cannot anchor a new one.
			if (candidate === parent && terminal.tabId === parent.tabId) candidate = undefined;
			if (!owned.closing && list.count(terminal.tabId) < this.#maxPerTab) candidate = terminal;
		}
		return candidate;
	}

	async #place(opts: CreateSurfaceOptions): Promise<string> {
		if (!isAbsolute(opts.cwd)) throw new Error("Orca launch requires an absolute cwd");
		opts.signal?.throwIfAborted();
		const list = await this.#inventory(), parent = this.#verifyParent(list);
		const anchor = opts.placement?.kind === "tab" ? undefined : this.#anchor(list, parent);
		opts.signal?.throwIfAborted();
		const id = `orca-${randomUUID()}`;
		try {
			const terminal = await place(parent, list, anchor);
			this.#owned.set(id, { terminal, cwd: opts.cwd, started: false, closing: false });
			return id;
		} catch {
			throw new AcquisitionUncertainError("Orca placement unconfirmed; do not retry or close a guessed pane", { kind: "surface-create", placement: anchor ? "split" : "tab" });
		}
	}

	#lookup(id: string): Split | null {
		const owned = this.#owned.get(id);
		if (owned === undefined) throw new Error("Not a split of this Orca session");
		return owned;
	}

	#observe(id: string, list: OrcaInventory): Split | null {
		const owned = this.#lookup(id);
		if (!owned) return null;
		// An inspection can begin before dispatch and complete after send. Its original
		// observer did not yet track this child, but the owner now knows it is invalid.
		try { if (list.present(owned.terminal)) return owned; }
		catch (error) { this.#links.forget(owned.terminal); throw error; }
		this.#links.forget(owned.terminal);
		this.#owned.set(id, null);
		return null;
	}

	#fresh(id: string, list: OrcaInventory): Split {
		this.#verifyParent(list);
		const owned = this.#observe(id, list);
		if (!owned || owned.started || owned.closing) throw new Error("Orca split is no longer fresh");
		return owned;
	}

	async waitForShellReady(id: string, opts?: { timeoutMs?: number }): Promise<void> {
		// Only the newly created, connected and writable split. Never infer readiness from a prompt.
		const owned = this.#lookup(id);
		if (!owned) throw new Error("Orca split already closed");
		const observe = this.#links.observer();
		await waitForGraph(list => observe(list).pending(owned.terminal.handle) ? undefined : this.#fresh(id, list), opts?.timeoutMs, true);
	}

	protected async dispatchScript(id: string, command: string, script: LaunchScript): Promise<string> {
		const { scriptPath, scriptPreamble } = script;
		if (!/^# Subagent (launch|resume) script for /.test(scriptPreamble)) throw new Error("Orca supports Pi scripts only");
		if (!isAbsolute(scriptPath) || /[\x00-\x1f\x7f]/.test(scriptPath)) throw new Error("Unsafe Orca launch path");
		const owned = this.#fresh(id, await this.#inventory());
		owned.started = true;
		// A split inherits Orca's folder, not necessarily the requested cwd (notably on resume). Keep
		// Maestro's command intact, send only the quoted script path, and exit the shell with the job.
		const before = [`cd -- ${shellQuote(owned.cwd)} || exit 1`, script.before].filter(Boolean).join("\n");
		const line = `exec ${buildScriptLaunchCommand({ scriptPath, platform: process.platform })}`;
		mkdirSync(dirname(scriptPath), { recursive: true });
		writeFileSync(scriptPath, scriptText(command, { scriptPreamble, before }), { flag: "wx", mode: 0o600 });
		const finish = this.#links.begin(this.#parent!, owned.terminal);
		try { await send(owned.terminal, line); }
		catch {
			finish();
			throw new AcquisitionUncertainError("Orca script dispatch unconfirmed", { kind: "command-dispatch", surfaceId: id });
		}
		finish(command);
		return scriptPath;
	}

	async listSurfaces(opts?: { timeoutMs?: number }): Promise<SurfaceInfo[]> {
		const ids = [...this.#owned].filter(([, value]) => value).map(([id]) => id);
		const list = await this.#inventory(opts?.timeoutMs), surfaces: SurfaceInfo[] = [];
		for (const id of ids) {
			const owned = this.#observe(id, list);
			if (owned) surfaces.push({ id, group: owned.terminal.tabId, workspaceId: owned.terminal.worktreeId });
		}
		return surfaces;
	}

	async inspectSurface(id: string): Promise<PaneInspection> {
		try {
			if (!this.#lookup(id) || !this.#observe(id, await this.#inventory())) return { kind: "missing" };
			return { kind: "present", agentStatus: "unknown", observedAt: Date.now() };
		} catch { return { kind: "unavailable" }; }
	}

	async closeSurface(id: string): Promise<void> {
		if (!this.#lookup(id)) return;
		const owned = this.#observe(id, await this.#inventory());
		if (!owned) return;
		if (owned.closing) throw new Error("Orca closure already requested");
		owned.closing = true;
		try {
			await close(owned.terminal);
			await this.waitForSurfaceAbsence(id);
		} finally { owned.closing = false; }
	}

	async waitForSurfaceAbsence(id: string, opts?: { timeoutMs?: number }): Promise<void> {
		if (!this.#lookup(id)) return;
		const observe = this.#links.observer();
		await waitForGraph(list => this.#observe(id, observe(list)) ? undefined : true, opts?.timeoutMs);
	}

	// Maestro reads ordinary child results from the session transcript and .exit. Its screen fallback
	// would accept a printed sentinel. Never offer screen text or invent process facts for this host.
	readScreen(): never { throw new Error("Orca screen evidence is unsupported"); }
	getProcessInfo(): never { throw new Error("Orca process inspection is unsupported"); }
	attachSurface(): SurfaceHandle { throw new Error("Orca cannot attach to an existing terminal"); }
	runCommand(): never { throw new Error("Orca supports script launch only"); }
	sendKeys(): never { throw new Error("Orca key injection is unsupported"); }
	createWorktreeSurface(): never { throw new Error("Orca worktree creation is unsupported"); }
	removeWorktreeSurface(): never { throw new Error("Orca worktree removal is unsupported"); }
	async listWorktreeSurfaces(): Promise<never> { throw new Error("Orca worktree listing is unsupported"); }
	reportOpenedPrimaryWorkspace(): undefined { return undefined; }
	focusWorkspace(): never { throw new Error("Orca workspace focus is unsupported"); }
	setTitle(): never { throw new Error("Orca title changes are unsupported"); }
}

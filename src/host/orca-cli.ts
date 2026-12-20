import { setTimeout as delay } from "node:timers/promises";
import { Deadline } from "@weihung1017/maestro/core/deadline";
import { execFileExe, execFileSyncExe } from "../exe.mjs";

export interface OrcaContext {
	handle: string;
	worktreeId: string;
}

export interface OrcaTerminal extends OrcaContext {
	worktreePath: string;
	tabId: string;
	leafId: string;
	ptyId: string;
	incarnationId: string;
}

type Fields = Record<string, unknown>;
function fields(value: unknown): Fields {
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Incomplete Orca response");
	return value as Fields;
}
const text = (v: unknown): v is string => typeof v === "string" && !!v.trim() && !/[\x00-\x1f\x7f]/.test(v);
const handle = (v: unknown): v is string => text(v) && /^term_[\w-]+$/.test(v);

export function orcaContext(env = process.env): OrcaContext | undefined {
	if (process.platform === "win32" || env.HERDR_ENV === "1" || env.HERDR_PANE_ID || env.TERM_PROGRAM !== "Orca") return;
	const { ORCA_TERMINAL_HANDLE: id, ORCA_WORKTREE_ID: worktreeId } = env;
	if (handle(id) && text(worktreeId)) return { handle: id, worktreeId };
}

const listArgs = ["list", "--limit", "1000"];
const args = (params: string[]) => ["terminal", ...params, "--environment", "local", "--json"];
const maxBuffer = 4 * 1024 * 1024;

// Never propagate stdout, stderr or an exec error: they can include other terminals' output or the input line.
function result(stdout: string): Fields {
	let value: unknown;
	try { value = JSON.parse(stdout); } catch { throw new Error("Invalid Orca response"); }
	const reply = fields(value);
	if (reply.ok !== true) throw new Error("Orca request failed");
	return fields(reply.result);
}

async function request(params: string[], deadline = 5_000): Promise<Fields> {
	if (deadline <= 0) throw new Error("Orca deadline expired");
	const stdout = await new Promise<string>((resolve, reject) => {
		execFileExe("orca", args(params), { deadline, maxBuffer }, (err, out) => {
			if (err) reject(new Error(`Orca terminal ${params[0]} failed`));
			else resolve(out);
		});
	});
	return result(stdout);
}

// A list is also negative evidence for Maestro's cancellation and supervision. A partial page, even if
// it contains the requested handle, cannot prove uniqueness or the absence of a previously owned PTY.
function inventory(reply: Fields) {
	const scope = fields(reply.hostScope), rows = reply.terminals;
	if (reply.truncated !== false || !Array.isArray(rows) || reply.totalCount !== rows.length ||
		!Array.isArray(scope.hostIds) || !scope.hostIds.includes("local") ||
		!Array.isArray(scope.omittedHostIds) || scope.omittedHostIds.includes("local")) throw new Error("Incomplete Orca local inventory");
	const byHandle = new Map<string, Fields>();
	for (const item of rows) {
		const row = fields(item);
		if (!handle(row.handle) || byHandle.has(row.handle) || !text(row.tabId) || !text(row.worktreeId) || !text(row.executionHostId))
			throw new Error("Ambiguous Orca terminal inventory");
		byHandle.set(row.handle, row);
	}
	function live(id: string): OrcaTerminal {
		const row = byHandle.get(id);
		if (!row || row.executionHostId !== "local" || row.connected !== true || row.writable !== true || row.orphaned === true)
			throw new Error("Orca terminal is not a writable local pane");
		const { worktreeId, worktreePath, tabId, leafId, ptyId, incarnationId } = row;
		if (!text(worktreeId) || !text(worktreePath) || !text(tabId) || !text(leafId) || !text(ptyId) || !text(incarnationId))
			throw new Error("Incomplete Orca terminal identity");
		for (const other of byHandle.values()) {
			if (other !== row && (other.ptyId === ptyId || (other.tabId === tabId && other.leafId === leafId)))
				throw new Error("Ambiguous Orca terminal identity");
		}
		return { handle: id, worktreeId, worktreePath, tabId, leafId, ptyId, incarnationId };
	}
	function contains(terminal: OrcaTerminal): boolean {
		return [...byHandle.values()].some(row => row.handle === terminal.handle || row.ptyId === terminal.ptyId ||
			(row.tabId === terminal.tabId && row.leafId === terminal.leafId));
	}
	return {
		live, contains,
		count: (tab: string) => [...byHandle.values()].filter(row => row.tabId === tab).length,
		has: (id: string) => byHandle.has(id),
		pending(id: string) {
			const row = byHandle.get(id);
			return !row || row.orphaned === true || row.connected === false || row.writable === false || row.ptyId === null;
		},
		present(terminal: OrcaTerminal): boolean {
			if (!contains(terminal)) return false;
			const row = live(terminal.handle);
			if (row.incarnationId !== terminal.incarnationId || row.ptyId !== terminal.ptyId || row.tabId !== terminal.tabId ||
				row.worktreeId !== terminal.worktreeId || row.worktreePath !== terminal.worktreePath || row.leafId !== terminal.leafId)
				throw new Error("Orca terminal identity changed");
			return true;
		},
	};
}

export type OrcaInventory = ReturnType<typeof inventory>;

/** Maestro's availability check is synchronous. Launch rechecks the pinned parent asynchronously. */
export function currentTerminals(): OrcaInventory {
	return inventory(result(String(execFileSyncExe("orca", args(listArgs), { timeout: 3_000, killSignal: "SIGKILL", maxBuffer, stdio: "pipe" }))));
}
export async function terminals(timeoutMs?: number): Promise<OrcaInventory> {
	return inventory(await request(listArgs, timeoutMs));
}

/** Retry only observations of a graph in transition, never the operation that changed it. */
export async function waitForGraph<T>(observe: (list: OrcaInventory) => T | undefined, timeoutMs = 5_000, starting = false): Promise<T> {
	const deadline = Deadline.after(timeoutMs);
	for (;;) {
		const list = await terminals(deadline.remainingMs()).catch(error => {
			// Orca can decline to list while it is spawning the new PTY.
			if (!starting) throw error;
			return undefined;
		});
		deadline.remainingMs();
		const value = list && observe(list);
		if (value !== undefined) return value;
		await delay(Math.min(200, deadline.remainingMs()));
	}
}

export async function place(parent: OrcaTerminal, before: OrcaInventory, anchor?: OrcaTerminal): Promise<OrcaTerminal> {
	const selector = parent.worktreeId.startsWith("folder:") ? parent.worktreeId : `id:${parent.worktreeId}`;
	const receipt = anchor
		? fields((await request(["split", "--terminal", anchor.handle, "--direction", "horizontal"], 30_000)).split)
		: fields((await request(["create", "--worktree", selector], 30_000)).terminal);
	const { handle: id, tabId } = receipt;
	if (!handle(id) || before.has(id) || !text(tabId) || (anchor
		? tabId !== anchor.tabId || !text(receipt.leafId)
		: before.count(tabId) || receipt.worktreeId !== parent.worktreeId || !text(receipt.ptyId)))
		throw new Error("Unverified Orca placement receipt");
	return waitForGraph(after => {
		if (after.pending(id)) return undefined;
		const child = after.live(id);
		if (!after.present(parent) || before.contains(child) || child.tabId !== tabId ||
			child.worktreeId !== parent.worktreeId || child.worktreePath !== parent.worktreePath ||
			(anchor ? !after.present(anchor) || child.leafId !== receipt.leafId : child.ptyId !== receipt.ptyId) ||
			(receipt.incarnationId !== undefined && receipt.incarnationId !== child.incarnationId))
			throw new Error("Unverified Orca placement");
		return child;
	}, 5_000, true);
}

export async function send(target: OrcaTerminal, line: string): Promise<void> {
	const receipt = fields((await request(["send", "--terminal", target.handle, "--text", line, "--enter"])).send);
	if (receipt.handle !== target.handle || receipt.accepted !== true || receipt.bytesWritten !== Buffer.byteLength(line) + 1)
		throw new Error("Orca did not confirm the complete launch line");
}

export async function close(target: OrcaTerminal): Promise<void> {
	const receipt = fields((await request(["close", "--terminal", target.handle])).close);
	if (receipt.handle !== target.handle || receipt.ptyStopVerdict) throw new Error("Orca did not confirm terminal closure");
}

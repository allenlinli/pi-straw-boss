import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Pane, Place } from '../herdr.ts';

export interface Address { id: string; file: string }
interface Run { id: string; name: string; agent?: string; persistent: boolean; delivery: string }
export interface Attempt { transferId: string; from: Address; runs: readonly Run[] }
export interface Receipt extends Attempt { to: Address }
export type Intent = { place: Place; echo: string } & ({ op: 'prepare' | 'abort'; attempt: Attempt } | { op: 'claim' | 'activate'; attempt: Receipt });
/** An unstarted reviewer has no run to transfer. It can first launch under a later controller. */
export interface Pair { owner: string; thread: string; created: number; worker: string; reviewer?: string; reviewerOwner?: string }
export interface Inventory { runs: { id: string; first: number }[]; pairs: Pair[] }
/** One atomic server record. The original launch and all possible fallback directories stay in order. Only activation advances owners. */
export interface Board extends Inventory {
	root: string;
	owners: Address[];
	place: Place;
	spent: string[];
	pending?: Inventory & { attempt: Attempt; to?: Address };
	active?: Receipt;
	key?: string;
	aborted?: Attempt;
}
export const same = (a: Address, b: Address) => a.id === b.id && a.file === b.file;
export const here = (a: Place, b: Place) => a.paneId === b.paneId && a.tabId === b.tabId && a.workspaceId === b.workspaceId && (!a.terminalId || a.terminalId === b.terminalId);
/** Herdr can move a terminal to another pane and reuse its old pane id. A live attempt itself may not move. */
export const sameTerminal = (a: Place, b: Place) => a.terminalId ? a.terminalId === b.terminalId : here(a, b);
export const uuid = (x: unknown): x is string => typeof x === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(x);
export function store(path: string, value: unknown) {
	mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
	const temp = `${path}.${randomUUID()}.tmp`;
	try {
		writeFileSync(temp, JSON.stringify(value), { mode: 0o600, flag: 'wx', flush: true });
		renameSync(temp, path);
	} finally { rmSync(temp, { force: true }); }
}
export const intentPath = (dir: string, nonce: string) => join(dir, '.requests', `${nonce}.json`);
export const boardPath = (dir: string, root: string) => join(dir, '.boards', `${root}.json`);
export const pointer = (file: string) => join(dirname(file), 'artifacts', file.slice(file.lastIndexOf('_') + 1, -6), 'sb-board.json');

/** The index names a record, never grants control. Check the owner, file and original place against the server's committed state on every read. */
function lookup(file: string, json = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'))): Board | undefined {
	if (!/_[a-zA-Z0-9][a-zA-Z0-9.-]*\.jsonl$/.test(file)) return;
	const ref = json(pointer(file)) as { dir: string; root: string } | undefined;
	if (ref === undefined) return;
	if (!uuid(ref.root)) throw new Error('Invalid board pointer');
	const b = json(boardPath(ref.dir, ref.root)) as Board;
	if (b.root !== ref.root) throw new Error('Invalid rotation record');
	return b;
}
export function boardKey(owner: string, file?: string, at?: Place): string | undefined {
	if (!file || !at) return;
	try {
		const b = lookup(file);
		if (b?.active && !b.pending && sameTerminal(b.place, at) && same(b.active.to, { id: owner, file })) return b.key;
	} catch { /* no receipt: the server refuses a transferred owner without its key */ }
}
/** The successor must also check inherited reviewer names. Only the server can authorize a launch. */
export function inheritedPairs(owner: string, file?: string): readonly Pair[] {
	if (!file) return [];
	try {
		const b = lookup(file);
		if (b?.active && same(b.active.to, { id: owner, file })) return b.pairs;
	} catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
	return [];
}
function launchFolders(parent: Pane, file: string, json?: (file: string) => unknown) {
	try {
		const b = lookup(file, json);
		if (!b?.active) return;
		const last = b.owners.at(-1)!;
		const visible = last.file === file && parent.agent === 'pi' && (!parent.tokens?.sb_role || parent.tokens.sb_role === 'main') && sameTerminal(b.place, { paneId: parent.pane_id, tabId: parent.tab_id, workspaceId: parent.workspace_id ?? '', terminalId: parent.terminal_id });
		const index = b.owners.findIndex(o => o.file === file);
		if (index === -1) return;
		return { visible, owners: b.owners, index, runs: b.runs };
	} catch { /* an unreadable record never attaches another session's rows */ }
}

/** Resolve each run once before the ordinary transcript and limit rules. A fallback may launch in any later owner's folder. */
export function boardRows<T extends { row: { id?: string } }>(parent: Pane | undefined, read: (file: string, only?: Set<string>) => T[], json?: (file: string) => unknown): T[] {
	const file = parent?.agent_session?.value;
	if (!parent || !file) return [];
	const board = launchFolders(parent, file, json);
	if (!board?.runs.length) return read(file);
	const transferred = new Set(board.runs.filter(r => r.first <= board.index).map(r => r.id));
	const own = read(file).filter(c => !transferred.has(c.row.id!));
	if (!board.visible) return own;
	const taken = new Map<string, T>();
	for (const [i, o] of board.owners.entries()) {
		const ids = new Set(board.runs.filter(r => r.first <= i).map(r => r.id));
		if (ids.size) for (const c of read(o.file, ids)) taken.set(c.row.id!, c);
	}
	return [...own, ...taken.values()];
}

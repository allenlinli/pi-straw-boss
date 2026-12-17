import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import type { SessionManager } from '@earendil-works/pi-coding-agent';
import type { Kit, Rotation } from '../state.ts';
import { type LiveAttempt, notice, release, reserve, targetRecord } from './fence.ts';
import { monitorSource } from './monitor.ts';
import { type Binder, exchange, type Inventory, participants, probeParticipants, Refusal } from './participants.ts';
import { saveRotation } from './rotation.ts';

export function survey(k: Kit) {
	const inventory = probeParticipants(k), monitor = monitorSource(k.pi, 'rotate', k.me());
	const probe = monitor.probe(Boolean(inventory));
	if (probe.transferId) throw new Error('Unresolved monitor transfer: verify the original offer');
	return { inventory, monitor, active: probe.active === true, verified: inventory?.host ? new Set(inventory.runs.map(r => r.id)) : undefined };
}

/** The only possible withdrawal is in this load, before shutdown. A malformed reply may hide an accepted reservation. */
export function liveSource(k: Kit, inventory: Inventory, monitor: ReturnType<typeof monitorSource>, active: boolean, handoff: string) {
	const { s, pi, guiDir } = k, from = { id: k.me(), file: s.file! };
	const peers = inventory.host ? participants(k, inventory.runs) : undefined;
	let monitorId: string | undefined, ledger = false, maestro = false, host = false, board = false;
	let ticket: ReturnType<typeof reserve> | undefined;
	const binders: Binder[] = [];
	const attempt = (): LiveAttempt => {
		if (!ticket) throw new Error('No rotation reservation');
		return ticket.a;
	};
	const address = ({ transferId, from, runs }: LiveAttempt) => structuredClone({ transferId, from, runs });
	return {
		async prepare() {
			if (!from.id || !isAbsolute(from.file)) throw new Error('Rotation requires a local session journal');
			if (active) monitorId = monitor.prepare();
			const a: LiveAttempt = { ...inventory, handoff, from, transferId: monitorId ?? randomUUID(), monitor: active, pane: s.at.paneId, tab: s.at.tabId, workspace: s.at.workspaceId };
			ticket = reserve(k, a);
			saveRotation(pi, s, { file: from.file, from: from.id, transferId: a.transferId, live: true });
			ledger = true;
			try { binders.push(exchange(k, 'todo-ledger', 'prepare', a, a.count)!); }
			catch (error) { if (error instanceof Refusal) ledger = false; throw error; }
			if (peers) {
				maestro = true;
				try { binders.push(exchange(k, 'maestro', 'prepare', a, a.count)!); }
				catch (error) { if (error instanceof Refusal) maestro = false; throw error; }
				const binding = peers.host.prepareHost(address(a));
				host = true;
				if (typeof binding?.bind !== 'function') throw new Error('Missing subagent host binder');
				binders.push(binding);
				board = true;
				await peers.board.prepare(address(a));
			}
			return a.transferId;
		},
		check() {
			const a = attempt();
			if (s.stopped || k.me() !== from.id || s.file !== from.file || s.fence?.id !== a.transferId || s.at.paneId !== a.pane || s.at.tabId !== a.tab || s.at.workspaceId !== a.workspace) throw new Error('The rotation source changed');
			if (!active && monitor.probe(true).active) throw new Error('Monitor work arrived during rotation');
		},
		async abort() {
			if (s.stopped) throw new Error('The source has already shut down');
			if (ticket) {
				const a = ticket.a;
				if (ledger) { exchange(k, 'todo-ledger', 'abort', a, a.count); ledger = false; }
				if (board) { await peers!.board.abort(address(a)); board = false; }
				if (maestro) { exchange(k, 'maestro', 'abort', a, a.count); maestro = false; }
				if (host) { peers!.host.abortHost(address(a)); host = false; }
			}
			if (monitorId) {
				const why = monitor.abort(monitorId);
				if (why) throw new Error(why);
			} else if (active && monitor.probe(true).transferId) throw new Error('Unknown monitor reservation');
			if (ticket) { saveRotation(pi, s, null); release(k, ticket.a, from); }
		},
		/** Never use the disposed API in setup. Persist both addresses before the first append. */
		bind(sm: SessionManager, write: () => Rotation) {
			const a = attempt(), to = { id: sm.getSessionId(), file: sm.getSessionFile() };
			try {
				if (!to.id || to.id === from.id || !to.file || !isAbsolute(to.file) || sm.getHeader()?.parentSession !== from.file) throw new Error('Invalid rotation destination');
				targetRecord(guiDir, a, to.file, to.id);
				for (const binder of binders) if (binder.bind(sm) !== undefined) throw new Error('Asynchronous or invalid setup binder');
				const rotation = write();
				ticket!.bound = structuredClone({ ...a, to: { id: to.id, file: to.file }, rotation });
			} catch (e) {
				// Throwing out of setup would prevent Pi from rebinding the new runtime and its fence.
				process.stderr.write(`straw-boss: ${notice(a, to.file)} ${String(e)}\n`);
			}
		},
	};
}

import { createHash } from 'node:crypto';
import { mkdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { ControlError } from '../server/socket.ts';
import { HolderSlow } from './guiport.ts';

const changes = new Set(['wait-act', 'wait-cancel', 'wait-cancel-one', 'standing-send']);
export const changesWait = (op: Record<string, unknown>) => changes.has(String(op.op));
/** A control timeout is not a refusal. Reserve the exact operation before writing to the socket. The holder can still
 * complete it after the caller dies. No message text goes into the marker; it is not a retry queue. */
export async function waitSend<T>(stateDir: string, from: string, op: Record<string, unknown>, send: () => Promise<T>): Promise<T> {
	if (!changesWait(op)) return send();
	const dir = join(stateDir, 'link', 'uncertain');
	const hash = createHash('sha256').update(JSON.stringify([from, Object.keys(op).sort().map(key => [key, op[key]])])).digest('hex');
	const path = join(dir, `${hash}.json`);
	const wait = typeof op.id === 'string' && /^L\d+$/.test(op.id) ? `, wait:"${op.id}"` : '';
	const warning = `Delivery is uncertain (${hash.slice(0, 16)}). Do not resend. Check board_read {only:"waits"${wait}} and confirm with the teammate first.`;
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	try {
		writeFileSync(path, JSON.stringify({ op: op.op, at: Date.now() }), { mode: 0o600, flag: 'wx', flush: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(warning);
		throw error;
	}
	let uncertain = false;
	try {
		return await send();
	} catch (error) {
		if (error instanceof HolderSlow || (error instanceof ControlError && error.sent)) {
			uncertain = true;
			throw new Error(`${error.message}. ${warning}`);
		}
		throw error;
	} finally {
		if (!uncertain) unlinkSync(path);
	}
}

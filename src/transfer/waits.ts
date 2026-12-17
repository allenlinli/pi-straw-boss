import { parseLinks } from '../pool/links.ts';
import { monitorLink } from './monitor.ts';

/** Tell the recipient which open waits need a person. Never promote words in a todo to a link or put those words in a prompt. */
export function manualWaits(snapshot: unknown) {
	const tasks = (snapshot as { tasks?: unknown } | undefined)?.tasks;
	const manual: string[] = [];
	let through = 0;
	if (!Array.isArray(tasks)) return { through, waits: '' };
	for (const task of tasks) {
		if (!Number.isSafeInteger(task?.id) || (task.status !== 'pending' && task.status !== 'in_progress')) continue;
		const text = task.metadata?.waitsOn;
		if (typeof text !== 'string' || !text.trim() || monitorLink(text.trim()) || typeof parseLinks(text) === 'object') continue;
		manual.push(`#${task.id}`);
		through = Math.max(through, task.id);
	}
	return { through, waits: manual.length ? `Manual waits: ${manual.join(', ')}. Read their waitsOn after import and check them yourself. No automatic wake is inferred from text.` : '' };
}

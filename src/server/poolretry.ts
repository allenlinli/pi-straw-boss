import { createHash } from 'node:crypto';
import { owned } from './queuejournal.ts';
import { join } from 'node:path';
import { writeDurable } from './towerstore.ts';

/** Advisory only: an expired or unreadable delay always goes through normal queue admission. */
export function poolRetry(base: string, key: string, text: string, now: number) {
	if (!/^(?:pool_|dispatch:|promote:|unbound:)/.test(key)) return;
	const path = join(base, 'pool-retry.json');
	const id = createHash('sha256').update(JSON.stringify([key, text])).digest('hex');
	const until: Record<string, number> = {};
	try {
		const raw: Record<string, unknown> = JSON.parse(owned(path));
		for (const [k, v] of Object.entries(raw)) if (typeof v === 'number' && v > now && v <= now + 7_200_000) until[k] = v;
	} catch { /* first attempt or damaged cache */ }
	return { delayed: !!until[id], hold: () => writeDurable(path, { ...until, [id]: now + 7_200_000 }) };
}

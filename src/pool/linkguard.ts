import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { READY_EVENT } from '../todoledger.ts';
import { parseLinks } from './links.ts';

function validate(value: unknown): string | undefined {
	if (parseLinks(value) === 'invalid') {
		return 'Use whitespace-separated links: car:<sha> (7–40 hex digits), train:<code> (e.g. 2026-12-09-a), ticket:<id>, release:<app>/<env>@<version>, todo:<session8>#<id>, todo:<uid> (t_…) or item:<p_id> (p_…). For plain text, start with a word without a link prefix.';
	}
}

/** The ledger may already be listening, or ask for registrations when it loads. */
export function registerLinkGuard(events: Partial<ExtensionAPI['events']> | undefined): void {
	const register = () => events?.emit?.('todo:namespace', { v: 1, ns: 'waitsOn', validate });
	register();
	events?.on?.(READY_EVENT, data => {
		if (typeof data === 'object' && data !== null && !Array.isArray(data) && 'v' in data && data.v === 1) register();
	});
}

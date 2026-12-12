import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { line } from '../safetext.ts';
import { GUARD_EVENT, type LedgerChange, READY_EVENT } from '../todoledger.ts';
import { parseLinks } from './links.ts';

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

function validate(value: unknown): string | undefined {
	if (typeof value !== 'string' || parseLinks(value) !== 'invalid') return;
	// Only an explicit list gets here. Inside it, even a token the parser treats as prose is an error.
	const bad = value.trim().split(/\s+/).find(token => typeof parseLinks(token) !== 'object')!;
	const text = line(bad.slice(0, 101));
	const shown = text.length > 100 ? `${text.slice(0, 100)}…` : text;
	return `First bad link in waitsOn: ${JSON.stringify(shown)}. Use whitespace-separated links: car:<sha> (7–40 hex digits), train:<code> (e.g. 2026-12-09-a), ticket:<id>, release:<app>/<env>@<version>, todo:<session8>#<id>, todo:<uid> (t_…) or item:<p_id> (p_…). For plain text, start with a word without a link prefix.`;
}

function writtenWait(spec: Record<string, unknown>): unknown {
	if (spec.waitsOn !== undefined) return spec.waitsOn;
	if (isRecord(spec.metadata)) return spec.metadata.waitsOn;
}

/** A namespace validator also sees carried waits on import and unrelated edits. Only a guard sees what the call wrote. */
function check({ op, params, after }: LedgerChange): string | undefined {
	if (params.action === 'import') return;
	if (op === 'create') {
		for (const spec of Array.isArray(params.tasks) ? params.tasks : [params]) {
			if (!isRecord(spec)) continue;
			const reason = validate(writtenWait(spec));
			if (reason) return reason;
		}
	}
	if (op !== 'update' || typeof writtenWait(params) !== 'string') return;
	// Read the effective value: the top-level field overrides metadata, and completing or deleting clears both.
	const task = after.find(t => isRecord(t) && t.id === params.id);
	if (isRecord(task) && isRecord(task.metadata)) return validate(task.metadata.waitsOn);
}

/** The ledger may already be listening, or ask for registrations when it loads. */
export function registerLinkGuard(events: Partial<ExtensionAPI['events']> | undefined): void {
	const register = () => events?.emit?.(GUARD_EVENT, { v: 1, id: 'sb-wait-links', imports: true, moves: true, check });
	register();
	events?.on?.(READY_EVENT, data => {
		if (isRecord(data) && data.v === 1) register();
	});
}

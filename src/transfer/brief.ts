import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Type } from 'typebox';

const planLimit = 2000, nextLimit = 500;
export const rotationParameters = () => Type.Object({
	reason: Type.String({ maxLength: 200 }),
	brief: Type.Optional(Type.Object({
		plan: Type.String({ maxLength: planLimit }),
		next: Type.String({ maxLength: nextLimit }),
	}, { additionalProperties: false })),
	handoff: Type.Optional(Type.String()),
});

export const prepareBrief = 'Call boss_rotate again with reason and brief only: plan = short overall plan with final decisions and limits, omitting superseded history; next = one next step pointing to its todo #id. Do not copy todos, checks or transcripts. sb writes the note and carries the ledger separately.';

/** Serialize only the two fields the caller supplied. Never build a prompt by reading a path on its behalf. */
export function briefText(brief: { plan: string; next: string } | undefined, handoff?: string) {
	if (brief === undefined) return;
	if (handoff !== undefined) throw new Error('Choose brief or handoff, not both.');
	const valid = (text: unknown, limit: number) => typeof text === 'string' && text.trim() && Array.from(text).length <= limit;
	if (!valid(brief?.plan, planLimit) || !valid(brief?.next, nextLimit)) throw new Error(`brief needs nonempty plan (up to ${planLimit} characters) and next (up to ${nextLimit}).`);
	return JSON.stringify({ plan: brief.plan, next: brief.next });
}

/** Each schedule owns the note and its sibling ledger snapshot, even if a prior command never ran. */
export function writeBrief(state: string, text: string) {
	mkdirSync(state, { recursive: true, mode: 0o700 });
	const path = join(mkdtempSync(join(state, 'rotate-')), 'brief.json');
	writeFileSync(path, text, { mode: 0o600, flag: 'wx' });
	return path;
}

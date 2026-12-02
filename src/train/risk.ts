export const points = { light: 1, medium: 2, heavy: 4 } as const;
export type Tier = keyof typeof points;
export function validSignals(value: unknown): value is string[] {
	return Array.isArray(value) && value.length >= 1 && value.length <= 6 && value.every(s => typeof s === 'string' && s.trim() && [...s].length <= 80);
}
export function declarationRefusal(value: string, head?: string): string | undefined {
	const match = /^(light|medium|heavy) @ ([0-9a-f]{40}) \| scope: ([^|]+) \| signals: (.+)$/.exec(value);
	if (!match || !match[3]!.trim() || [...match[3]!].length > 160 || !validSignals(match[4]!.split('; ')) || match[4]!.split('; ').some(s => s.includes(';'))) return 'sb: risk: give light, medium or heavy @ sha40 | scope: 1–160 characters | signals: 1–6 signals of 1–80 characters separated by ; ';
	if (match[2] !== head) return 'sb: risk: re-declare at the new head (補申報)';
}

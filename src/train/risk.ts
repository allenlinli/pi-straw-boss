export interface Sizing { minCars: number; maxCars: number; maxHeavy: number; budget?: number }
export function sizing(project: Record<string, unknown>, app: Record<string, unknown>): Sizing | string {
	const cfg = { ...project, ...app }, budgeted = cfg.budget !== undefined;
	for (const [field,min,max] of [['minCars',1,32],['maxCars',1,32],['maxHeavy',0,Infinity],['budget',1,Infinity],['maxWaitMin',0,Infinity]] as const) {
		const v = cfg[field];
		if (v !== undefined && (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > max)) return `integration.${field} must be a whole number from ${min}${max === Infinity ? ' upwards' : ` to ${max}`}`;
	}
	const minCars = Number(cfg.minCars ?? 4), maxCars = Number(cfg.maxCars ?? (budgeted ? 32 : 4));
	if (budgeted && minCars > maxCars) return `integration.minCars ${minCars} exceeds maxCars ${maxCars}`;
	return {minCars,maxCars,maxHeavy:Number(cfg.maxHeavy ?? 1),...(budgeted ? {budget:Number(cfg.budget)} : {})};
}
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

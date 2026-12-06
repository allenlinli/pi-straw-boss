import { isCode, isObject, SHA_RE } from './spec.ts';
export type Departs = { maxCars: number; maxWaitMin: number; oldest: string; budget?: number; points?: number }
export const bumpedTier = (tier: Tier): Tier => tier === 'light' ? 'medium' : 'heavy';
export const heavierTier = (left: Tier, right: Tier): Tier => points[left] >= points[right] ? left : right;
export interface Retained { head: string; tier: Tier }
export interface Risk { tier: Tier; declared: Tier; signals: readonly string[]; bumped?: string; retained?: string }
export function rowRefusal(v: unknown): string | undefined {
	if (!isObject(v) || typeof v.tier !== "string" || !Object.hasOwn(points,v.tier) || typeof v.declared !== "string" || !Object.hasOwn(points,v.declared) || !validSignals(v.signals) || Object.keys(v).some(k=>!['declared','tier','signals','bumped','retained'].includes(k))) return 'risk needs a tier, declared tier and 1–6 signals';
	if (v.retained !== undefined) {
		if (typeof v.retained !== 'string' || !SHA_RE.test(v.retained) || v.bumped !== undefined) return 'risk.retained must be the prior head instead of a bumped train';
		if (heavierTier(v.tier as Tier, v.declared as Tier) !== v.tier) return 'risk.tier cannot be below the declared tier on a test-only retake';
		return;
	}
	if (v.bumped !== undefined && !isCode(v.bumped)) return 'risk.bumped must name a train code';
	const expected = v.bumped === undefined ? v.declared : bumpedTier(v.declared as Tier);
	if (v.tier !== expected) return 'risk.tier must match declared, or rise one tier (capped at heavy) on a bumped train';
}
export function loadRefusals(cars: readonly {risk?: Risk}[], cfg?: Sizing): string[] {
	if (!cfg || cfg.budget === undefined) return [];
	const out: string[] = [];
	if (cars.length > cfg.maxCars) out.push(`sb: maxCars: ${cars.length} cars exceed ${cfg.maxCars}`);
	let sum=0, heavy=0;
	cars.forEach(({risk},i)=>{ if (!risk) out.push(`sb: spec.cars[${i}].risk is required by budget`); else {sum+=points[risk.tier]; if (risk.tier==='heavy') heavy++;} });
	if (cars.length > cfg.minCars && sum > cfg.budget) out.push(`sb: budget: ${sum} points exceed ${cfg.budget}`);
	if (cars.length > cfg.minCars && heavy > cfg.maxHeavy) out.push(`sb: maxHeavy: ${heavy} heavy cars exceed ${cfg.maxHeavy}`);
	return out;
}
export interface Sizing { maxWaitMin: number; minCars: number; maxCars: number; maxHeavy: number; budget?: number }
export function sizing(project: Record<string, unknown>, app: Record<string, unknown>): Sizing | string {
	const cfg = { ...project, ...app }, budgeted = cfg.budget !== undefined && app.budget !== null;
	for (const [field,min,max] of [['minCars',1,32],['maxCars',1,32],['maxHeavy',0,Infinity],['budget',1,Infinity],['maxWaitMin',0,Infinity]] as const) {
		if (!budgeted) continue;
		const v = cfg[field];
		if (v !== undefined && (typeof v !== 'number' || !Number.isSafeInteger(v) || v < min || v > max)) return `integration.${field} must be a whole number from ${min}${max === Infinity ? ' upwards' : ` to ${max}`}`;
	}
	const minCars = typeof cfg.minCars === "number" ? cfg.minCars : 4, maxCars = typeof cfg.maxCars === "number" ? cfg.maxCars : (budgeted ? 32 : 4);
	if (budgeted && minCars > maxCars) return `integration.minCars ${minCars} exceeds maxCars ${maxCars}`;
	return {minCars,maxCars,maxWaitMin:typeof cfg.maxWaitMin === "number" ? cfg.maxWaitMin : 60,maxHeavy:typeof cfg.maxHeavy === "number" ? cfg.maxHeavy : 1,...(budgeted ? {budget:Number(cfg.budget)} : {})};
}
export const points = { light: 1, medium: 2, heavy: 4 } as const;
export type Tier = keyof typeof points;
export function validSignals(value: unknown): value is string[] {
	return Array.isArray(value) && value.length >= 1 && value.length <= 6 && value.every(s => typeof s === 'string' && s.trim() && [...s].length <= 80);
}
const declaration = /^(light|medium|heavy) @ ([0-9a-f]{40}) \| scope: ([^|]+) \| signals: (.+)$/;
export function declarationRefusal(value: string, head?: string): string | undefined {
	const match = declaration.exec(value);
	// Control, bidi and zero-width characters make the confirm preview and the slip read differently from the bytes; ttt refuses them too.
	if (!match || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value) || !match[3]!.trim() || [...match[3]!].length > 160 || !validSignals(match[4]!.split('; ')) || match[4]!.split('; ').some(s => s.includes(';'))) return 'sb: risk: give light, medium or heavy @ sha40 | scope: 1–160 characters | signals: 1–6 signals of 1–80 characters separated by ; ';
	if (!head) return 'sb: missing slip head: give the final 40-hex commit';
	if (!SHA_RE.test(head)) return 'sb: malformed slip head: give the final 40-hex commit';
	if (match[2] !== head) return `sb: risk @ ${match[2]} differs from slip head ${head}; re-declare at the new head (補申報)`;
}

export function receiptRisk(value: string | undefined, head: string, row: Risk | undefined, budgeted: boolean, retained?: Retained): string | undefined {
	if (value === undefined) return budgeted ? 'the forwarded slip needs a risk declaration for this budgeted app' : row ? 'the forwarded slip has no risk declaration; omit the risk row' : undefined;
	const bad = declarationRefusal(value, head);
	if (bad) return bad;
	if (!budgeted && !row) return undefined;
	const match = declaration.exec(value)!, effective = retained && heavierTier(retained.tier, match[1] as Tier);
	if (row?.retained !== retained?.head || (retained && row?.tier !== effective)) return retained ? `test-only retake: keep tier ${effective} and set risk.retained to ${retained.head}, without bumped` : 'risk.retained needs a test-only retake verified at receipt';
	if (row?.declared !== match[1] || JSON.stringify(row?.signals) !== JSON.stringify(match[4]!.split('; '))) return 'copy declared and signals exactly from the forwarded slip';
}

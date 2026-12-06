export interface Identity { tickets: string[]; branch: string }
export interface Candidate extends Identity { app: string; head: string; train?: string; phase: 'waiting' | 'riding' }
export interface Finding { kind: 'ticket' | 'branch' | 'unknown' | 'conflict' | 'files'; paths?: string[]; note?: string }
import { isObject, isName, SHA_RE } from './spec.ts';
export interface Clash { baseUnread?: true; at: string; count: number; pairs: (Finding & Candidate)[] }
export function classify(x: Identity, y: Identity, facts: {paths?: string[]; conflicts?: string[]; unknown?: string; large?: boolean; note?: string}): Finding | undefined {
	if (x.tickets.some(t => y.tickets.includes(t))) return {kind:'ticket'};
	if (x.branch && x.branch === y.branch) return {kind:'branch'};
	if (facts.unknown) return {kind:'unknown', note:facts.unknown};
	if (facts.conflicts?.length) return {kind:'conflict', paths:facts.conflicts.slice(0,10), note:facts.note};
	if (facts.large || facts.paths?.length) return {kind:'files', paths:facts.paths?.slice(0,10), note:facts.large ? 'large' : facts.note};
	return undefined;
}
export function validClash(value:unknown):value is Clash {
	return isObject(value) && typeof value.at==='string' && Number.isFinite(Date.parse(value.at)) && Number.isSafeInteger(value.count) && Array.isArray(value.pairs) && value.pairs.every(p=>isObject(p) && isName(p.app) && typeof p.head==='string' && SHA_RE.test(p.head) && typeof p.branch==='string' && Array.isArray(p.tickets) && p.tickets.length>0 && p.tickets.every(t=>typeof t==='string') && ['waiting','riding'].includes(String(p.phase)) && ['ticket','branch','unknown','conflict','files'].includes(String(p.kind)) && (p.note===undefined || typeof p.note==='string') && (p.paths===undefined || (Array.isArray(p.paths) && p.paths.length<=10 && p.paths.every(path=>typeof path==='string'))));
}
export function clashLine(result?: Clash): string {
	return result?.pairs.length ? 'clashes: ' + result.pairs.map(p => `${p.tickets[0]} ${p.kind}${p.paths?.length ? ` (${p.paths.join(', ')})` : ''}${p.note ? ` [${p.note}]` : ''}`).join('; ') : '';
}

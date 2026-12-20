import { m } from "./sentences.ts";
import { getLocale } from "./paraglide/runtime.js";

// Only these nouns take a theme's words. While a pack loads, the page uses the base messages.
const BASE = {
	role_ally: m.role_ally, role_run: m.role_run, role_main: m.role_main, role_member: m.role_member, role_train: m.role_train, role_subagent: m.role_subagent, role_tower: m.role_tower, role_outpost: m.role_outpost,
	role_outside: m.role_outside, role_session: m.role_session, head_tower: m.head_tower, outposts: m.outposts, outside_net: m.outside_net, comms: m.comms, spec_base: m.spec_base, you: m.you, documents: m.documents,
};
export type NounKey = keyof typeof BASE;
export const NOUN_KEYS = Object.keys(BASE) as readonly NounKey[];
export type NounPack = Partial<Record<string, Partial<Record<NounKey, string>>>>;
let pack: NounPack | undefined;
export const usePack = (next: NounPack | undefined) => void (pack = next);
export const noun = (key: NounKey): string => pack?.[getLocale()]?.[key] ?? BASE[key]();
export const roleName = (role: string) => Object.hasOwn(BASE, `role_${role}`) ? noun(`role_${role}` as NounKey) : role;

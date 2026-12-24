import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import type { recordOf } from "./claims.ts";
import { factoryPrioritySource } from "./factoryrecord.ts";
import { forkPrioritySource, rememberForkPriority } from "./forktext.ts";
import { claimSource } from "./pool/store.ts";
import { writeJson } from "./server/record.ts";
import type { Kit } from "./state.ts";
import { GUARD_EVENT, isSnapshotV1, type LedgerChange, READY_EVENT, sessionTasks } from "./todoledger.ts";

// The todo carry of a rotation or a handover (docs/specs/2026-12-02-todo-pool.md §5, G1 to G3, G5's race): the old main records for its successor what list it is owed (`<state dir>/carry/<successor>.json`), and the
// successor's guard `sb-carry` refuses a new todo (a `create`, a flow's import) until the list came over by an import, by the handoff's file or by the predecessor's session file. Updates and deletes pass. The carry
// ends at that import, or lapses after 30 minutes with one line, so a broken file never blocks a main for good. A handover also leaves the heir mark (`<state dir>/pool/heirs/<from>.json`) from the moment the new id
// is known until the role record says `handedOver`, so the successor counts as its predecessor's lineage head before that record is written.

export const CARRY_MESSAGE = "straw-boss-carry", CARRY_MS = 30 * 60_000;
export interface Carry { v: 1; from: string; fromFile?: string; todosPath?: string; todosHash?: string; at: number; /** What the old main kept of its claimed work (claims.ts). */ claims?: ReturnType<typeof recordOf> }
type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const safe = (id: string) => typeof id === "string" && id.length > 0 && id.length <= 128 && !/^\.+$/.test(id);
const fileOf = (dir: string, id: string) => { if (!safe(id)) throw new Error(`not a session id: ${String(id).slice(0, 40)}`); return join(dir, `${encodeURIComponent(id)}.json`); };
const read = (file: string): Json | undefined => { try { const v = JSON.parse(readFileSync(file, "utf8")); return isObject(v) ? v : undefined; } catch { return undefined; } };

export const carryDir = (guiDir: string) => join(guiDir, "carry");
export const heirsDir = (guiDir: string) => join(guiDir, "pool", "heirs");
export function writeCarry(guiDir: string, to: string, c: Omit<Carry, "v">): void {
	mkdirSync(carryDir(guiDir), { recursive: true, mode: 0o700 });
	let todosHash: string | undefined;
	if (c.todosPath) try { todosHash = createHash("sha256").update(readFileSync(c.todosPath)).digest("hex"); } catch { /* session fallback */ }
	writeJson(fileOf(carryDir(guiDir), to), { v: 1, ...c, todosHash });
}
export function readCarry(guiDir: string, to: string): Carry | undefined {
	const c = safe(to) ? read(fileOf(carryDir(guiDir), to)) : undefined;
	return c && c.v === 1 && typeof c.from === "string" && typeof c.at === "number" ? (c as unknown as Carry) : undefined;
}
/** An import inherits priority only from the source sb handed this recipient. Check the ledger's chosen import form, never a flow or two competing source arguments. */
export function handedTasks(state: string, c: LedgerChange, adopted: (file: string, recipient: string) => string | undefined): unknown[] {
	const p = c.params, to = c.sessionId;
	if (p.action !== "import" || p.flow !== undefined || (typeof p.path === "string") === (typeof p.session === "string")) return [];
	const file = resolve(c.cwd, String(p.path ?? p.session));
	if (p.append === true) {
		if (typeof p.path !== "string") return [];
		return forkPrioritySource(state, file, to) ?? factoryPrioritySource(state, file, to) ?? claimSource(state, file, to);
	}
	const carry = readCarry(state, to);
	if (typeof p.session === "string") {
		const from = carry?.fromFile === file ? carry.from : adopted(file, to);
		return from ? sessionTasks(file, from) : [];
	}
	if (!carry || carry.todosPath !== file) return [];
	if (!carry.todosHash) return carry.fromFile ? sessionTasks(carry.fromFile, carry.from) : []; // older sb handoff
	try {
		const bytes = readFileSync(file);
		if (createHash("sha256").update(bytes).digest("hex") !== carry.todosHash) return [];
		const snapshot = JSON.parse(bytes.toString("utf8"));
		return isSnapshotV1(snapshot) ? snapshot.tasks : [];
	} catch { return []; }
}
/** Whether `to` still has a list to import: until then its own is empty, and must stay so. */
export const owesCarry = (guiDir: string, to: string, now: number): boolean => ((c) => c !== undefined && now - c.at <= CARRY_MS)(readCarry(guiDir, to));
export const endCarry = (guiDir: string, to: string) => void (safe(to) && rmSync(fileOf(carryDir(guiDir), to), { force: true }));
/** The heir mark of a handover under way: `to` is the lineage head of `from` until `handedOver` is written or the open fails (§5 G5). */
export function writeHeir(guiDir: string, from: string, to: string, at: number): void {
	mkdirSync(heirsDir(guiDir), { recursive: true, mode: 0o700 });
	writeJson(fileOf(heirsDir(guiDir), from), { to, at });
}
export const heirOf = (guiDir: string, from: string): string | undefined => ((h) => (typeof h?.to === "string" ? h.to : undefined))(safe(from) ? read(fileOf(heirsDir(guiDir), from)) : undefined);
export const clearHeir = (guiDir: string, from: string) => void (safe(from) && rmSync(fileOf(heirsDir(guiDir), from), { force: true }));

/** The first message's import lines: the handoff's file first, the predecessor's session file as the fallback (or alone when no file was written); none when there was nothing to carry. Never "recreate". */
export function carryLines(o: { todosPath?: string; fromFile?: string; carry: boolean }, whose: string): string[] {
	if (!o.carry) return [];
	const bySession = o.fromFile ? JSON.stringify({ action: "import", session: o.fromFile }) : undefined;
	const first = o.todosPath
		? `First call todo with ${JSON.stringify({ action: "import", path: o.todosPath })} to restore ${whose} list with its ids, anchors and evidence.${bySession ? ` If that file is gone or the import is refused, call todo with ${bySession} instead.` : ""}`
		: bySession ? `sb could not write ${whose} list to a file: first call todo with ${bySession} to restore it with its ids, anchors and evidence.` : `sb could not write ${whose} list to a file, and has no session file of it to import from: tell the tower with call_tower.`;
	return [`${first} Until the import, sb refuses new todos (it lets updates and deletes through).`];
}
/** The guard's refusal text: both import calls. */
export const carryRefusal = (c: Carry) => `sb: import your predecessor's todos first: ${c.todosPath ? `todo ${JSON.stringify({ action: "import", path: c.todosPath })}` : "(no file was written)"}${c.fromFile ? ` (or ${JSON.stringify({ action: "import", session: c.fromFile })} if the file is gone)` : ""}. Nothing was created.`;
/** Whether a guarded change adds work the carry must come before: a `create`, or an import by a flow; an import of a list (by `path` or `session`, not appending) or of a move file passes. */
const adds = (change: LedgerChange) => change.op === "create" && (change.params.action !== "import" || typeof change.params.flow === "string");
const fromPredecessor = (tasks: unknown, from: string) => Array.isArray(tasks) && tasks.some((t) => isObject(t) && isObject(t.origin) && t.origin.session === from);

export function registerCarry(kit: Kit): void {
	const { pi, cfg, guiDir, me } = kit;
	let lapsed: Carry | undefined;
	/** The carry still owed by `id`: one the list already holds ends it, one past 30 minutes lapses (and is told once at the next turn's start). */
	const owed = (id: string, tasks?: unknown): Carry | undefined => {
		const c = id ? readCarry(guiDir, id) : undefined;
		if (!c) return undefined;
		if (fromPredecessor(tasks, c.from)) return void endCarry(guiDir, id);
		if (cfg.now() - c.at > CARRY_MS) return void ((lapsed = c), endCarry(guiDir, id));
		return c;
	};
	const check = (change: LedgerChange) => {
		if (!isObject(change?.params) || !adds(change)) return undefined;
		const c = owed(change.sessionId || me(), change.before);
		return c ? carryRefusal(c) : undefined;
	};
	const register = () => pi.events?.emit?.(GUARD_EVENT, { v: 1, id: "sb-carry", imports: true, moves: true, check });
	register();
	pi.events?.on(READY_EVENT, (data) => { if (isObject(data) && data.v === 1) register(); });
	// The import that ends the carry: a list import, by the file or by the session, that the ledger took.
	pi.on("tool_result", (event, ctx) => {
		const input = event.input as Json | undefined;
		if (event.toolName === "todo" && !event.isError && input?.action === "move" && typeof input.to === "string" && input.to !== "pool") rememberForkPriority(guiDir, ctx.sessionManager, input.to);
		if (event.toolName !== "todo" || event.isError || !isObject(input) || input.action !== "import" || input.append === true || (typeof input.path !== "string" && typeof input.session !== "string")) return;
		if (me() && readCarry(guiDir, me())) endCarry(guiDir, me());
	});
	pi.on("before_agent_start", () => {
		if (me()) owed(me());
		if (!lapsed) return undefined;
		const c = lapsed;
		lapsed = undefined;
		return { message: { customType: CARRY_MESSAGE, content: `sb: the todo carry from session ${c.from} lapsed after 30 minutes with no import; sb no longer refuses new todos. If its list matters, import it now (${c.fromFile ? JSON.stringify({ action: "import", session: c.fromFile }) : "see the handoff"}).`, display: true } };
	});
}

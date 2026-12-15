import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { type Slot, renameInto, towerId } from "./record.ts";
import { ARCHIVE, PENDING, INHERITED, EVENT_ID, type Entry, type Fault, type Journal, archives, digest, directory, entryName, inherited, journal, originalPath, owned, parse, pending, stat, token } from "./queuejournal.ts";
import type { RunRecord, NoteRow } from "./towerrunstore.ts";
import { type QueuedEvent, type ServiceRecord, MAX_QUEUE, ensureDir, headDir, safe, towerDir, towersDir, writeDurable } from "./towerstore.ts";

// The CLI's operations still require the offline writer lock. Automatic recovery has no
// selector, restore, run-token, remote, GUI or control-socket entry point.
export type Operation = { kind: "preview"; ids?: string[] } | { kind: "quarantine"; snapshot: string; ids?: string[] } | { kind: "restore"; snapshot: string };
const names = (dir: string) => directory(dir) ? readdirSync(dir).filter(n => n.endsWith(".json")) : [];
const idsOf = (value: unknown): value is string[] => Array.isArray(value) && value.every(v => typeof v === "string");
export function validRun(r: RunRecord, workspace: string): boolean {
	return !!r && typeof r.id === "string" && r.workspace === workspace && ["local", "ally"].includes(r.kind) &&
		idsOf(r.events) && (r.acted === undefined || idsOf(r.acted)) && (r.covered === undefined || idsOf(r.covered)) &&
		(r.claimed === undefined || r.claimed === true) && (r.retryOwn === undefined || r.retryOwn === true) &&
		(r.outcome === undefined || ["done", "timeout", "quit", "crashed", "herdr-restart"].includes(r.outcome));
}

/** Unlike the status readers, maintenance cannot skip unreadable evidence. A note can outlive
 * the run that committed it. An old record without acknowledgements cannot prove a return. */
function ownership(base: string, workspace: string, automatic: boolean) {
	const unavailable = new Set<string>(), records = new Map<string, RunRecord>(), runs = join(base, "runs"), notes = join(base, "notes.jsonl");
	for (const name of names(runs)) {
		const r = parse<RunRecord>(owned(join(runs, name)));
		if (!validRun(r, workspace) || `${safe(r.id)}.json` !== name) throw new Error("Ambiguous run evidence");
		if (automatic && r.kind === "ally") continue; // the link inbox is independent
		if (!r.outcome) throw new Error("An unfinished run may own this queue");
		records.set(r.id, r);
		for (const id of [...(r.acted ?? r.events), ...(r.covered ?? [])]) unavailable.add(id);
	}
	if (stat(notes)) for (const line of owned(notes).split("\n")) {
		if (!line.trim()) continue;
		const n = parse<NoteRow>(line);
		if (!n || typeof n.run !== "string" || !["local", "ally"].includes(n.kind) || (n.covers !== undefined && !idsOf(n.covers))) throw new Error("Ambiguous note evidence");
		if (automatic && n.kind !== "local") continue;
		const owner = records.get(n.run);
		if (owner && n.covers) owner.covered ??= n.covers;
		for (const id of n.covers ?? []) unavailable.add(id);
	}
	return { unavailable, records };
}

function identity(slot: Slot, workspace: string) {
	const base = towerDir(slot, workspace);
	if (base !== join(towersDir(slot), workspace) || !directory(towersDir(slot)) || !directory(base)) throw new Error("Unknown workspace tower");
	const head = join(headDir(slot), "service.json");
	if (directory(headDir(slot)) && stat(head)) {
		const h = parse<ServiceRecord>(owned(head));
		if (h?.kind !== "head" || typeof h.workspace !== "string" || h.workspace === workspace) throw new Error("Ambiguous head workspace");
	}
	// The directory outlives service.json. A new selection must still match the preview's
	// service (or its absence); an already fenced batch belongs to this folder across reopens.
	const { dev, ino } = lstatSync(base, { bigint: true });
	const owner = digest(JSON.stringify([slot.dir, slot.hash, workspace, `${dev}:${ino}`]));
	const file = join(base, "service.json");
	if (!stat(file)) return { base, owner, service: null };
	const svc = parse<ServiceRecord>(owned(file));
	if (!svc || svc.kind !== undefined || svc.workspace !== workspace || svc.id !== towerId(slot, workspace) || typeof svc.created !== "string" || !Number.isFinite(Date.parse(svc.created)) ||
		typeof svc.pane !== "string" || typeof svc.tab !== "string" || !Number.isSafeInteger(svc.seq) || svc.seq < 0) throw new Error("Ambiguous workspace owner");
	return { base, owner, service: svc.created };
}

interface Row { event: QueuedEvent; entry: Entry; legacy: boolean }
function rowAt(dir: string, name: string, legacy = false): Row {
	const path = join(dir, name), raw = owned(path), event = parse<QueuedEvent>(raw);
	if (!event || typeof event.id !== "string" || !EVENT_ID.test(event.id) || !Number.isSafeInteger(event.seq) || event.seq < 0 || entryName(event) !== name ||
		!["boss", "timer", "notice", "intercom"].includes(event.kind) || typeof event.at !== "string" || !Number.isFinite(Date.parse(event.at)) || typeof event.text !== "string" ||
		(event.kind === "intercom" && (typeof event.from?.id !== "string" || typeof event.messageId !== "string"))) throw new Error("Ambiguous queue row");
	const { id, seq, kind, at } = event;
	return { event, legacy, entry: { id, seq, kind, at, bytes: Buffer.byteLength(raw), sha256: digest(raw), ...(legacy ? { legacy: true } : {}) } };
}
const eligible = ({ event: e, legacy }: Row, excluded: Set<string>, held: boolean, fault?: Fault) => (!legacy || held) &&
	(e.taken === undefined || (e.taken?.run === fault?.id && fault?.events.includes(e.id))) &&
	(e.parked === undefined || (held && e.parked === true)) && e.drop === undefined && (!!fault || !excluded.has(e.id));
function inspect(queue: string) {
	// A recurring notice can have the same id as another occurrence. Its sequence
	// identifies its own file; only an offline selection by id needs a unique id.
	const legacy = join(queue, "parked"), rows = new Map<string, Row>(), sequences = new Set<number>();
	const ids = new Set<string>(), repeated = new Set<string>();
	for (const dir of [queue, legacy]) for (const name of names(dir)) {
		const row = rowAt(dir, name, dir === legacy), { id, seq } = row.entry;
		if (sequences.has(seq)) throw new Error("The snapshot contains an ambiguous queue identity");
		if (ids.has(id)) repeated.add(id);
		rows.set(name, row);
		ids.add(id);
		sequences.add(seq);
	}
	return { rows, sequences, ids, repeated };
}
const stale = () => new Error("The snapshot changed or ownership is ambiguous; inspect it again");

export function queueHold(slot: Slot, workspace: string, op: Operation, now: number) {
	return execute(slot, workspace, op, now);
}

/** Called synchronously, only for an ended local run with no successor. */
export function holdFault(slot: Slot, workspace: string, run: RunRecord, now: number) {
	const { id, startedAt, endedAt, pid, started, outcome, claimed, events, acted, covered, lease } = run;
	return execute(slot, workspace, { kind: "fault", fault: { id, startedAt, endedAt, pid, started, outcome, claimed, events, acted, covered, lease } }, now);
}

function execute(slot: Slot, workspace: string, op: Operation | { kind: "fault"; fault: Fault }, now: number) {
	const { base, owner, service } = identity(slot, workspace), queue = join(base, "queue"), root = join(base, ARCHIVE);
	const earlier = inherited(base), active = pending(base), batches = archives(base);
	const fault = op.kind === "fault" ? op.fault : undefined;
	const receipt = join(base, "queue-recovered.json");
	const keyOf = (r: Fault) => digest(JSON.stringify([owner, r.id, r.startedAt]));
	if (fault && !(active?.operation === "quarantine" && active.fault) && stat(receipt)) {
		const keys = parse<unknown>(owned(receipt));
		if (!idsOf(keys) || !keys.length || keys.some(k => !/^[a-f0-9]{64}$/.test(k))) throw stale();
		if (keys.includes(keyOf(fault))) return;
	}
	const { unavailable: excluded, records } = ownership(base, workspace, !!fault), { rows, sequences, ids: existing, repeated } = inspect(queue);
	// The order of equal timestamps is not a generation. Cover every ended local run
	// already present, including ones a later pruning might leave last in the list.
	const remember = (r: Fault) => writeDurable(receipt, [...new Set([keyOf(r), ...[...records.values()].filter(x => x.kind === "local").map(keyOf)])]);
	if (fault) {
		const record = records.get(fault.id);
		if (!service || !record || record.startedAt !== fault.startedAt || record.outcome !== fault.outcome || record.claimed !== fault.claimed ||
			(active && (!active.fault || keyOf(active.fault) !== keyOf(fault)))) throw stale();
	}
	const preview = (ids?: string[], limit = Infinity) => {
		const chosen = new Set(ids);
		const selected = [...rows.values()].filter(row => {
			const held = earlier.has(entryName(row.entry)), e = row.event;
			if (fault) {
				if (held || row.legacy || e.parked === true || e.drop === true) return false;
				// Only this ended run's own unacknowledged claims may move. Never turn a
				// skipped row into waiting work when attach cleans up orphan claims.
				if (e.taken !== undefined) {
					const claim = records.get(e.taken?.run);
					if (!claim?.events.includes(e.id) || !Number.isFinite(Date.parse(e.taken.at))) throw stale();
					if (claim.acted?.includes(e.id) || claim.covered?.includes(e.id)) return false;
					if (claim.id !== fault.id || !claim.acted) throw stale();
				}
				if (!eligible(row, excluded, false, fault)) throw stale();
				return true;
			}
			return row.entry.seq <= limit && (!ids || chosen.has(e.id)) && eligible(row, excluded, held);
		})
			.map(row => row.entry).sort((a, b) => a.seq - b.seq);
		if (!fault && selected.some(row => repeated.has(row.id))) throw stale();
		if (ids && (ids.length !== chosen.size || selected.length !== ids.length)) throw stale();
		return { owner, service, rows: selected, fault };
	};
	if (op.kind === "preview") {
		const unresolved = batches.flatMap(snapshot => {
			const folder = join(root, snapshot);
			if (!directory(folder) || stat(join(folder, "restore.json"))) return [];
			const batch = journal(join(folder, "quarantine.json"));
			return batch?.fault ? [{ snapshot, rows: batch.rows }] : [];
		});
		if (active) return { workspace, pending: active.operation, snapshot: active.snapshot, rows: active.rows, unresolved };
		const plan = preview(op.ids);
		return { workspace, rows: plan.rows, skipped: rows.size - plan.rows.length, snapshot: plan.rows.length ? token(plan) : null, batches, unresolved };
	}
	const automatic = fault && !active ? preview() : undefined;
	if (fault && automatic && !automatic.rows.length) return remember(fault);
	const kind = op.kind === "fault" ? "quarantine" : op.kind;
	const snapshot = op.kind === "fault" ? active?.snapshot ?? token(automatic!) : op.snapshot;
	const folder = join(root, snapshot), marker = join(base, PENDING);
	if (active && (active.operation !== kind || active.snapshot !== snapshot)) throw new Error(`Resume --${active.operation} ${active.snapshot} first`);
	const found = directory(folder), seal = join(folder, "quarantine.json"), review = join(folder, "restore.json");
	if (found && stat(review)) throw new Error("This snapshot was already restored for review");
	const held = found ? journal(seal) : undefined;
	if (kind === "quarantine" && held) throw new Error("This snapshot is already quarantined");
	if (kind === "restore" && (held?.operation !== "quarantine" || held.snapshot !== snapshot)) throw stale();
	const plan = active ?? held ?? automatic ?? preview(op.kind === "quarantine" ? op.ids : undefined, Number(snapshot.split("-")[0]));
	if (!plan.rows.length || plan.owner !== owner || token(plan) !== snapshot) throw stale();
	const batch: Journal = active ?? { owner, service: plan.service, rows: plan.rows, fault: plan.fault, operation: kind, snapshot, started: new Date(now).toISOString() };
	const work: (() => void)[] = [];
	// Validate the entire batch before publishing the fence. On retry, exactly one original must
	// exist for each file, and every existing review copy must be our own byte-for-byte output.
	for (const entry of batch.rows) {
		const name = entryName(entry), destination = join(folder, name), source = kind === "quarantine" ? originalPath(base, entry) : join(queue, name);
		const current = rows.get(name), archived = found && stat(destination) ? rowAt(folder, name) : undefined;
		if (!batch.fault && (repeated.has(entry.id) || (!current && existing.has(entry.id)))) throw stale();
		const original = archived ?? current;
		// A settlement belongs to the copy the run took, not every future notice
		// with the same key and text. Check again when resuming or restoring it.
		if (batch.fault && original?.event.taken) {
			const claim = records.get(batch.fault.id) ?? batch.fault;
			if (claim.acted?.includes(entry.id) || claim.covered?.includes(entry.id)) throw stale();
		}
		if (!original || original.entry.seq !== entry.seq || original.entry.sha256 !== entry.sha256 || !eligible(original, excluded, Boolean(archived) || earlier.has(name), batch.fault)) throw stale();
		if (kind === "quarantine") {
			if (!archived && original.legacy !== Boolean(entry.legacy)) throw stale();
			if (archived) { if (!active || current) throw stale(); continue; }
			if (process.platform !== "win32" && (stat(source)!.mode & 0o077)) throw new Error("Unsafe queue file permissions");
			work.push(() => renameInto(source, destination));
		} else {
			if (!archived) throw stale();
			const parked = { ...archived.event, parked: true };
			if (current) {
				if (!active || current.legacy || current.entry.sha256 !== digest(JSON.stringify(parked))) throw stale();
			} else {
				if (sequences.has(entry.seq) || stat(source)) throw stale();
				work.push(() => writeDurable(source, parked));
			}
		}
	}
	if (kind === "restore" && rows.size + work.length > 2 * MAX_QUEUE) throw new Error("Queue full; keep the archive until there is room for review");
	if (!found) ensureDir(folder);
	if (kind === "restore" && !directory(queue)) ensureDir(queue);
	if (!active) writeDurable(marker, batch);
	for (const perform of work) perform();
	if (kind === "quarantine" && earlier.size) {
		for (const e of batch.rows) earlier.delete(entryName(e));
		writeDurable(join(base, INHERITED), [...earlier]);
	}
	// The marker always wins over the receipt. A crash between these two writes
	// resumes this exact list; after the rename even an empty queue may grow safely.
	if (kind === "quarantine" && batch.fault) remember(batch.fault);
	renameInto(marker, kind === "restore" ? review : seal);
	return { workspace, snapshot, state: kind === "restore" ? "parked" : "quarantined", count: batch.rows.length };
}

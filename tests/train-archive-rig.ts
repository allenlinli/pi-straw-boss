import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { type ArchiverDeps, trainArchiver } from "../src/server/trainarchive.ts";
import { type Board, boardPath, type BoardStep, type CarRow, carsDir, trainboardDir, type Writer, writeBoard } from "../src/train/board.ts";
import { addState, carFileName, emptyCar, type NoticeRecord } from "../src/train/cars.ts";

// Finished trains on real folders, for the tests of the archive (train-archive*.test.ts): boards with every kind of file a train's folder holds, their cars and notices, and an archiver with a clock of its own.

export const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR, NOW = Date.parse("2026-11-20T10:00:00Z");
export const ago = (ms: number) => new Date(NOW - ms).toISOString();
export const sha = (n: number) => n.toString(16).padStart(12, "0") + "0".repeat(28);
const writer: Writer = { session: "s-train", pane: "p", pid: 4001, started: "2026-11-01T07:00:00Z" };
export const row = (head: string): CarRow => ({ tickets: [`T-${Number.parseInt(head.slice(0, 12), 16)}`], branch: "b", head, coordinator: "s-coord", departs: "next", accept: "none", accepted: ["e2e"] });
export const step = (id: number, kind: BoardStep["kind"], status: BoardStep["status"], over: Partial<BoardStep> = {}): BoardStep => ({ id, kind, name: `${kind} ${id}`, status, round: 1, ...over });
export const LANDED = [step(1, "assemble", "completed", { outcome: "passed" }), step(2, "land", "completed", { outcome: "passed" })];
export const boardOf = (code: string, heads: string[], over: Partial<Board> = {}): Board => ({ v: 1, project: "acme", app: "web", code, writer, updated: ago(5 * MIN), round: 1, cars: heads.map(row), steps: LANDED, ...over });

const roots: string[] = [];
export const newState = () => (roots.push(mkdtempSync(join(process.env.SB_TEST_ROOT!, "arc-"))), roots.at(-1)!);
export const cleanStates = () => { for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true }); };

type End = "returned" | "dropped" | "landed" | undefined;
export interface CarPlan { end?: End; told?: "delivered" | "escalated" | "pending"; train?: string; at?: string }
/** The car file and its notice, as the server writes them: received for a train, then its end. */
export function plantCar(dir: string, head: string, plan: CarPlan = {}, project = "acme") {
	const at = plan.at ?? ago(4 * MIN), by = { role: "main" as const, name: "integ", session: "s-integ" }, r = row(head);
	let file = emptyCar({ project, app: "web", tickets: r.tickets, branch: r.branch, head, coordinator: r.coordinator });
	file = addState(file, { state: "received", fields: { train: plan.train ?? "2026-11-20-a", departs: "next" }, by, at: new Date(Date.parse(at) - HOUR).toISOString() });
	if (plan.end) file = addState(file, { state: plan.end, fields: plan.end === "landed" ? { version: "1.2.3", commit: sha(99), carrier: plan.train ?? "2026-11-20-a" } : { reason: "red" }, by, at });
	const told = (state: string) => (plan.told === "pending" && state === (plan.end ?? "received") ? { attempts: [{ at, outcome: "failed" as const }] } : { attempts: [{ at, outcome: "delivered" as const }], ...(plan.told === "escalated" ? { escalatedAt: at } : { deliveredAt: at }) });
	const notice: NoticeRecord = { v: 1, states: Object.fromEntries(file.states.map((s) => [s.state, told(s.state)])) };
	const cars = carsDir(dir, project), name = carFileName("web", head);
	mkdirSync(cars, { recursive: true });
	writeFileSync(join(cars, name), `${JSON.stringify(file)}\n`);
	writeFileSync(join(cars, name.replace(/\.json$/, ".notice.json")), `${JSON.stringify(notice)}\n`);
	return file;
}
/** A train's folder with a file of each kind beside the board, and its departure settings. */
export function plantTrain(dir: string, code: string, heads: string[], over: Partial<Board> = {}) {
	const board = boardOf(code, heads, over), folder = dirname(boardPath(dir, board.project, code));
	writeBoard(dir, board);
	for (const s of board.steps) (writeFileSync(join(folder, `step-${s.id}.json`), JSON.stringify({ id: s.id, text: "階段" })), writeFileSync(join(folder, `gate-${s.id}.json`), JSON.stringify({ v: 1, step: s.id, train: code, kind: s.kind, name: s.name, state: "passed", message: "exit 0", pid: 4001, log: "/x.log", updated: board.updated })));
	heads.forEach((head, i) => writeFileSync(join(folder, `car-${i + 1}.json`), JSON.stringify({ v: 1, car: { app: "web", head }, accepted: [{ kind: "e2e", nod: "可以，上線" }] })));
	const departures = join(trainboardDir(dir), board.project, "departures");
	mkdirSync(departures, { recursive: true });
	writeFileSync(join(departures, `${code}.json`), `${JSON.stringify({ v: 1, project: board.project, code, app: "web", file: "/x/apps.json", revision: 1, apps: { web: { base: "develop", overlap: 1 } } })}\n`);
	return board;
}

/** Every file under a folder by its path in it, as text. */
export function filesOf(dir: string, at = ""): Record<string, string> {
	let entries;
	try { entries = readdirSync(join(dir, at), { withFileTypes: true }); } catch { return {}; }
	return Object.assign({}, ...entries.map((e) => (e.isDirectory() ? filesOf(dir, join(at, e.name)) : { [join(at, e.name)]: readFileSync(join(dir, at, e.name), "utf8") })));
}
export const liveCodes = (dir: string, project = "acme") => { try { return readdirSync(join(trainboardDir(dir), project)).filter((n) => /^\d{4}-/.test(n)).sort(); } catch { return []; } };

export class Stopped extends Error {}
export function archiver(dir: string, over: Partial<ArchiverDeps> & { at?: () => number } = {}) {
	const logs: { event: string; facts: Record<string, string | number | boolean> }[] = [], { at, ...deps } = over;
	const a = trainArchiver({ stateDir: dir, now: at ?? (() => NOW), log: (event, facts) => void logs.push({ event, facts }), alive: () => false, pause: async () => {}, ...deps });
	return { ...a, logs, events: () => logs.map((l) => l.event) };
}

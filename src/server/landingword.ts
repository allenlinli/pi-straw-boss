import { createHash } from "node:crypto";
import { stamp } from "../header.ts";
import { type CarFile, endOf, type StateEntry } from "../train/cars.ts";
import { isCode, shortCode } from "../train/spec.ts";
import type { CarBook } from "./carbook.ts";
import type { Intercom } from "./carnotices.ts";
import type { TodoLife } from "./cartodos.ts";
import { iso } from "./phrase.ts";

// What a train landed goes to the project's releaser as a handover, built from what the cars say (docs/specs/2026-12-23-car-settle.md): app, version, verified targets, cars, heads, commits, and the cars that did not land. The integrator reads
// no old train for it and writes only a hold or a remark of its own.

/** A train whose cars do not all have their end is told all the same this long after its last landing. */
const OPEN_MS = 10 * 60_000;
/** How long a project without a live releaser is left alone. */
const AWAY_MS = 60_000;
const MAX_CARS = 40;

interface Landing { project: string; app: string; code: string; landed: { life: TodoLife; end: StateEntry }[]; out: { file: CarFile; end: StateEntry }[]; open: CarFile[] }
/** The landings no releaser has heard of, one for each app of a train (one without `verified` is from before sb sent these, when the integrator did); a train that still carries a car waits for it, ten minutes at most. */
export function landings(lives: readonly TodoLife[], now: number): Landing[] {
	const trains = new Map<string, Landing>();
	for (const life of lives) {
		const { file } = life, end = endOf(file), code = end?.carrier ?? file.states.find((s) => s.state === "received")?.train;
		if (!isCode(code)) continue;
		const key = `${file.project}/${file.app}/${code}`, t = trains.get(key) ?? { project: file.project, app: file.app, code, landed: [], out: [], open: [] };
		trains.set(key, t);
		if (!end) t.open.push(file); else if (end.state === "landed") t.landed.push({ life, end }); else t.out.push({ file, end });
	}
	return [...trains.values()].filter((t) => t.landed.some(({ life, end }) => Array.isArray(end.verified) && !life.notice?.todo?.done.releaser) && (!t.open.length || now - Math.max(...t.landed.map(({ end }) => Date.parse(end.at))) >= OPEN_MS));
}
const list = (cars: readonly string[]) => `${cars.slice(0, MAX_CARS).join("; ")}${cars.length > MAX_CARS ? `; and ${cars.length - MAX_CARS} more` : ""}`;
const nameOf = (file: CarFile) => `${file.car.tickets.join(", ")} (${file.car.head.slice(0, 12)})`;
export function landingText(t: Landing): string {
	const versions = [...new Set(t.landed.map(({ end }) => (typeof end.version === "string" ? end.version : "without a new release")))];
	const verified = [...new Set(t.landed.flatMap(({ end }) => (Array.isArray(end.verified) ? (end.verified as string[]) : [])))];
	return [
		`sb: landed: ${t.project}/${t.app} ${versions.join(", ")}, train ${shortCode(t.code)}, ${verified.length ? `read back at that version on ${verified.join(", ")}` : "read back on no target"}.`,
		`Cars: ${list(t.landed.map(({ life, end }) => `${nameOf(life.file)} as ${String(end.commit).slice(0, 12)}`))}.`,
		...(t.out.length ? [`Not landed: ${list(t.out.map(({ file, end }) => `${nameOf(file)} ${end.state}: ${String(end.reason).slice(0, 160)}`))}.`] : []),
		...(t.open.length ? [`No end yet: ${list(t.open.map(nameOf))}.`] : []),
		"sb wrote this from the cars' records. Ask the integrator for holds before you release.",
	].join("\n");
}

export interface LandingDeps { book: Pick<CarBook, "todoRead" | "updateTodo">; now(): number; intercom(): Intercom | undefined; /** The live main that holds the project's release duty. */ releaser(project: string): Promise<string | undefined>; log?(event: string, facts: Record<string, string | number | boolean>): void }
export function landingWord(d: LandingDeps) {
	const away = new Map<string, number>();
	/** Asked at each look of the notice sender. A project without a releaser keeps its landings as long as the book does; the next releaser gets them. */
	return async (): Promise<void> => {
		const now = d.now();
		for (const t of landings(d.book.todoRead().lives, now)) {
			if (now - (away.get(t.project) ?? -Infinity) < AWAY_MS) continue;
			const intercom = d.intercom(), to = intercom && await d.releaser(t.project).catch(() => undefined);
			if (!to) { away.set(t.project, now); continue; }
			const by = t.landed.at(-1)!.end.by, id = createHash("sha256").update(JSON.stringify([t.project, t.app, t.code, ...t.landed.map(({ end }) => end.at)])).digest("hex").slice(0, 16);
			const text = stamp({ from: { name: by.name, id: by.session, role: by.role }, kind: "car_notice", scope: "session", to: [{ name: to, id: to, role: "session" }], reply: false }, landingText(t));
			const sent = await intercom.send(to, { text, messageId: `landing-${id}` }).catch(() => undefined);
			if (sent?.delivered !== true) { away.set(t.project, now); continue; }
			for (const { life, end } of t.landed) d.book.updateTodo(life.project, life.key, end, (r) => { r.done.releaser = { at: iso(d.now()), how: to.slice(0, 128) }; });
			d.log?.("cars-landing", { project: t.project, train: t.code, cars: t.landed.length });
		}
	};
}

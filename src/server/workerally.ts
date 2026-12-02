import { join } from "node:path";
import { capDir, readDevice } from "../capacity.ts";
import { createReservations } from "../capres.ts";
import { gate, turnOfDoor as turnOf, WorkerRepeat } from "./workergate.ts";
export { gate, turnOfDoor, WorkerRepeat } from "./workergate.ts";
import { type Opened, type OpenRequest, OpenLimitError, type PeerSender } from "../opener.ts";
import { admitPoints } from "../workercap.ts";
import type { WorkerSpec } from "../workerslip.ts";
import { modelRefusal, dropWorktree, type Git, prepareWorktree } from "./workeropen.ts";
import { bookOfAsk, putBook } from "./workerbook.ts";

// The box opens a worker for a confirmed pool item, checking capacity and preparing its worktree.
// Serialize opens so two workers cannot both take the last point of room.

/** What a worker open carries past the opener's own fields (runtools.ts sets it from the run's taken messages, never from the model's arguments). */
export interface WorkerSlip { spec: WorkerSpec; ask?: string }
export interface WorkerDoor {
	stateDir: string;
	home: string;
	now(): number;
	/** The workspace's checkout. */
	checkout(): Promise<string>;
	/** The project the run's team binds on this computer: the checkout must be inside it. */
	within?: string;
	/** Whether `dir` is inside `root` (link/routing.ts `inside`). */
	inside(dir: string, root: string): boolean;
	/** apps.json's integration bases of the checkout: no worker takes them. */
	reserved?(checkout: string): string[];
	/** Why no more mains may open for the device (allyroute.ts `openedRoom`). */
	room(): string | undefined;
	open(request: OpenRequest): Promise<Opened>;
	/** The worker's `opened` route, with its fields; written before the door lets the next open in. */
	route(opened: Opened, worker: NonNullable<import("./allyroute.ts").Route["worker"]>, ask: string | undefined): void;
	/** A `tower-reply` to the slip's ask, by code. */
	reply(ask: string, text: string): Promise<unknown>;
	log(event: string, facts: Record<string, string | number | boolean>): void;
	git?: Git;
}


export function openWorker(d: WorkerDoor, peer: PeerSender, request: OpenRequest & { slip: WorkerSlip }): Promise<Opened> {
	const { spec, ask } = request.slip;
	return turnOf(d.stateDir, async () => {
		let reservation: string | undefined, made: Awaited<ReturnType<typeof prepareWorktree>> | undefined, checkout = "", opened: Opened | undefined;
		const store = createReservations(capDir(join(d.stateDir, "board")), d.now);
		const prior = ask ? bookOfAsk(d.stateDir, d.now(), ask) : undefined;
		if (prior) throw new WorkerRepeat(`A worker was already opened for this slip (session ${prior.main}); its report answers the device's ask, so nothing was opened or sent again`);
		try {
			const { config, budget } = gate(d, peer);
			const model = modelRefusal(config.models, spec.model);
			if (model) throw new OpenLimitError(model);
			checkout = await d.checkout();
			if (d.within !== undefined && !d.inside(checkout, d.within)) throw new OpenLimitError("this workspace's checkout is outside the project the team binds on this computer");
			const got = admitPoints({ room: () => readDevice(capDir(join(d.stateDir, "board")), d.now()), store }, budget, spec.points, { session: "", worker: "", self: true });
			if ("refusal" in got) throw new OpenLimitError(`${got.refusal}: this worker needs ${spec.points}`);
			reservation = got.id;
			made = await prepareWorktree({ checkout, spec, home: d.home, ...(d.reserved ? { reserved: d.reserved(checkout) } : {}), ...(d.git ? { git: d.git } : {}) });
			opened = await d.open({ ...request, role: "worker", worker: { dir: made.dir, branch: made.branch, base: made.base, points: spec.points, label: spec.label, ...(spec.model ? { model: spec.model } : {}), ...(made.rework ? { rework: true } : {}) } });
			if (ask) putBook(d.stateDir, d.now(), { ask, main: opened.main, at: d.now() });
			d.route(opened, { points: spec.points, branch: made.branch, path: made.dir, base: made.base, baseSha: made.baseSha, label: spec.label }, ask);
			try { store.claim(reservation, opened.main); } catch { /* it expires; the row counts the worker */ }
			d.log("worker-opened", { main: opened.main, branch: made.branch, points: spec.points, rework: made.rework === true });
			return opened;
		} catch (error) {
			// After the open returned the worker runs: its worktree, its reservation, and its ask are its own (RV-F004).
			if (opened) return (d.log("worker-route-failed", { main: opened.main, why: (error as Error).message.slice(0, 200) }), opened);
			if (reservation) try { store.drop(reservation); } catch { /* it expires */ }
			if (made) await dropWorktree({ checkout, prepared: made, ...(d.git ? { git: d.git } : {}) });
			const why = (error as Error).message;
			d.log("worker-refused", { branch: spec.branch, why: why.slice(0, 200) });
			if (ask) await d.reply(ask, `The box did not open worker ${spec.label} (branch ${spec.branch}): ${why}`).catch((e: Error) => d.log("worker-refused-reply-failed", { error: e.message.slice(0, 160) }));
			throw error;
		}
	});
}

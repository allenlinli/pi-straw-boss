// What finished merge trains cost the readers (docs/specs/2026-12-23-train-archive.md): time and file calls of one full round of each periodic or per-request reader, on a generated state folder of N ended trains and M open ones.
// The same script and the same folder measure any checkout: node scripts/bench-trains.ts [--src <checkout>] [ended] [open]. A checkout that has the archive moves the ended trains first, and the move is timed too.
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { monitorEventLoopDelay } from "node:perf_hooks";
import { setTimeout as sleep } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { fileCalls } from "../tests/fs-calls.ts";

const args = process.argv.slice(2), at = args.indexOf("--src"), src = resolve(at < 0 ? "." : args.splice(at, 2)[1]!), ENDED = Number(args[0] ?? 800), OPEN = Number(args[1] ?? 10), ROUNDS = 15, DAY = 86_400_000, NOW = Date.now();
const load = (file: string) => import(pathToFileURL(join(src, "src", file)).href) as Promise<Record<string, any>>;
const board = await load("train/board.ts"), cars = await load("train/cars.ts"), { departedApp } = await load("train/departure.ts"), yard = await load("server/trainyard.ts"), { runningTrains } = await load("server/restartguard.ts");
const { waitResolver } = await load("server/waitresolve.ts"), { trainHits } = await load("owner/trains.ts"), store = await load("server/towerstore.ts"), { sweepTrainboards } = await load("server/trainsweep.ts"), { trainStatus } = await load("server/traincmds.ts");

const root = mkdtempSync(join(tmpdir(), "sb-bench-trains-")), iso = (ms: number) => new Date(ms).toISOString(), sha = (n: number) => n.toString(16).padStart(12, "0") + "0".repeat(28);
const total = ENDED + OPEN, letters = (n: number) => String.fromCharCode(97 + Math.floor(n / 26), 97 + (n % 26));
// 30 days of departures, about 27 a day, the newest last; the median train has 15 files and 10 KB.
const startOf = (i: number) => NOW - 29 * DAY + Math.floor((i / total) * 29 * DAY), codeOf = (i: number) => `${iso(startOf(i)).slice(0, 10)}-${letters(i % 400)}`;
const put = (file: string, value: unknown) => writeFileSync(file, `${JSON.stringify(value)}\n`);
const KINDS = ["assemble", "merge", "full-check", "deploy", "deploy-verify", "land"];
for (let i = 0; i < total; i++) {
	const code = codeOf(i), open = i >= ENDED, updated = iso(open ? NOW - 60_000 : startOf(i) + 3 * 3_600_000), heads = [sha(2 * i + 1), sha(2 * i + 2)], folder = join(root, "trainboard", "acme", code);
	const rows = heads.map((head, k) => ({ tickets: [`T-${2 * i + k}`], branch: `fix/t-${2 * i + k}`, head, coordinator: `s-coord-${i % 9}`, departs: "next", accept: "/r/accept.json", accepted: ["e2e"] }));
	const steps = KINDS.map((kind, k) => ({ id: k + 1, kind, name: `${kind} of the train`, status: open && k > 1 ? "pending" : open && k === 1 ? "in_progress" : "completed", round: 1, ...(open && k > 0 ? {} : { outcome: "passed" }), ...(kind === "merge" ? { holds: { lane: "web" } } : {}) }));
	board.writeBoard(root, { v: 1, project: "acme", app: "web", code, writer: { session: `s-${i}`, pane: `p${i}`, pid: 999_000 + (i % 900), started: iso(startOf(i)) }, updated, round: 1, cars: rows, steps });
	for (const s of steps) if (s.status !== "pending") (put(join(folder, `step-${s.id}.json`), { v: 1, id: s.id, sb: { text: "x".repeat(700) } }), put(join(folder, `gate-${s.id}.json`), { v: 1, step: s.id, train: code, kind: s.kind, name: s.name, state: open && s.id === 2 ? "running" : "passed", message: "exit 0", pid: 999_999, log: "/tmp/x.log", updated }));
	rows.forEach((r, k) => put(join(folder, `car-${k + 1}.json`), { v: 1, car: { app: "web", tickets: r.tickets, branch: r.branch, head: r.head }, accepted: [{ kind: "e2e", what: "y".repeat(400), nod: "ok" }] }));
	mkdirSync(join(root, "trainboard", "acme", "departures"), { recursive: true });
	put(join(root, "trainboard", "acme", "departures", `${code}.json`), { v: 1, project: "acme", code, app: "web", file: "/x/apps.json", revision: 1, apps: { web: { base: "develop", overlap: 1, targets: { ws: {} } } } });
	mkdirSync(join(root, "trainboard", "acme", "cars"), { recursive: true });
	for (const r of rows) {
		let file = cars.emptyCar({ project: "acme", app: "web", tickets: r.tickets, branch: r.branch, head: r.head, coordinator: r.coordinator });
		const by = { role: "main", name: "integ", session: "s-integ" };
		file = cars.addState(file, { state: "received", fields: { train: code, departs: "next" }, by, at: iso(startOf(i)) });
		if (!open) file = cars.addState(file, { state: "landed", fields: { version: "1.0.0", commit: sha(9), carrier: code }, by, at: updated });
		const name = cars.carFileName("web", r.head);
		put(join(root, "trainboard", "acme", "cars", name), file);
		put(join(root, "trainboard", "acme", "cars", name.replace(/\.json$/, ".notice.json")), { v: 1, states: Object.fromEntries(file.states.map((s: { state: string; at: string }) => [s.state, { attempts: [{ at: s.at, outcome: "delivered" }], deliveredAt: s.at }])) });
	}
}
const slot = { stateDir: root, dir: root, herdr: "", primary: true, hash: "0".repeat(16), slot8: "00000000" };
mkdirSync(join(root, "tower", "w1"), { recursive: true });
put(join(root, "tower", "w1", "opened.json"), { entries: Array.from({ length: total }, (_, i) => ({ key: `k${i}`, sender: "s-integ", outcome: "opened", at: startOf(i), opened: { tab: "t", pane: "p", main: `s-${i}`, sender: "s-integ", train: { project: "acme", code: codeOf(i) }, kept: { base: "develop", heads: [sha(2 * i + 1), sha(2 * i + 2)], url: "https://git.example.test/acme.git" } } })) });

const round = (ms: number) => Math.round(ms * 100) / 100, out: Record<string, unknown> = { src: src === resolve(".") ? "this checkout" : "base", ended: ENDED, open: OPEN };
try {
	const alive = () => false, seam = yard.trainyardSeam({ stateDir: root, env: {}, alive, load: () => ({ now: 1, cores: 8 }) }), readers: Record<string, () => unknown> = {
		"page reading": () => seam.yards({ trains: [], mains: new Set(), integrators: new Set() }),
		"wait round of a step, todo call of a train": () => board.readTrainboards(root, { project: "acme", max: 4096 }).trains.map((b: unknown) => board.factsOf(b, { now: Date.now(), alive, opened: departedApp(root) })),
		"restart guard": () => runningTrains(root, { alive }), "opener quota": () => board.readTrainboards(root, { project: "acme" }),
		"opener ledger": () => store.readLedger(slot, "w1", Date.now()), "train: wait on an ended train": () => waitResolver(root, [], [], [])(`train:${codeOf(ENDED - 5)}`),
		"owner lookup by ticket": () => trainHits({ stateDir: root, now: Date.now() }, `T-${2 * ENDED - 9}`, 64, () => {}), "overdue slip": () => yard.endedSlip(root, undefined, "s-coord-1", { app: "web", head: sha(2 * ENDED - 9) }),
		"train status": () => trainStatus({ stateDir: root, alive, load: () => ({ now: 1, cores: 8 }) }), "daily prune (dry run)": () => sweepTrainboards({ stateDir: root, alive, dryRun: true }),
	};
	if (existsSync(join(src, "src/server/trainarchive.ts"))) {
		const { trainArchiver } = await load("server/trainarchive.ts"), archiver = trainArchiver({ stateDir: root, now: Date.now, log: () => {}, alive, opens: store.archivedOpens(slot, Date.now), pause: () => sleep(2) }), lag = monitorEventLoopDelay({ resolution: 1 });
		lag.enable();
		const began = performance.now(), moved = await archiver.look();
		await sleep(5);
		lag.disable();
		out.move = { trains: moved, totalMs: round(performance.now() - began), longestStallMs: round(lag.max / 1e6), p99StallMs: round(lag.percentile(99) / 1e6) };
		readers["look for finished trains (each minute)"] = () => archiver.look();
	}
	const rows: Record<string, unknown> = {};
	for (const [name, run] of Object.entries(readers)) {
		const first = performance.now();
		await run();
		const cold = performance.now() - first, times: number[] = [];
		for (let k = 0; k < ROUNDS; k++) { const t = performance.now(); await run(); times.push(performance.now() - t); }
		times.sort((a, b) => a - b);
		rows[name] = { medianMs: round(times[ROUNDS >> 1]!), maxMs: round(times.at(-1)!), firstMs: round(cold), fileCalls: (await fileCalls(run)).calls.length };
	}
	console.log(JSON.stringify({ ...out, readers: rows }, null, 1));
} finally { rmSync(root, { recursive: true, force: true }); }

import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { createMainDuty } from "../src/mainduty.ts";
import { createPresence } from "../src/presence.ts";
import type { Kit } from "../src/state.ts";
import { type Board, boardPath, writeBoard } from "../src/train/board.ts";
import { FakeHerdr } from "./fakes.ts";

const code = "2026-11-06-m", project = "acme", debounce = 50, refresh = 4 * 60_000;
const board = (kind: Board["steps"][number]["kind"]): Board => ({
	v: 1, project, code, app: "web", updated: "2026-11-07T08:00:00Z", round: 1, cars: [],
	writer: { session: "train-1", pid: 4300, started: "2026-11-07T06:00:00Z" },
	steps: [{ id: 1, kind, name: "n", status: "in_progress", round: 1 }],
});

// Real atomic writes and presence queue; the test decides which directory events arrive and when.
function rig(t: TestContext) {
	const root = fs.mkdtempSync(join(tmpdir(), "step-refresh-")), file = boardPath(root, project, code);
	const herdr = new FakeHerdr(), pane = herdr.addPane("wA:p1", "wA:t1");
	const kit = {
		pi: { on: (event: string, leave: () => void) => { if (event === "session_shutdown") t.after(leave); } },
		cfg: { run: herdr.runFor(pane.pane_id), detectMs: 10, events: herdr.events }, guiDir: root,
		me: () => "train-1", role: () => "train",
		s: { isTrain: true, train: { project, code }, kids: new Set(), c: { listSessions: async () => [] }, at: { paneId: pane.pane_id, workspaceId: "wA", tabId: "wA:t1" } },
	} as unknown as Kit;
	let notify: fs.WatchListener<string> | undefined;
	const watch = t.mock.method(fs, "watch", (path: fs.PathLike, _options: fs.WatchOptions, listener: fs.WatchListener<string>) => {
		if (!fs.existsSync(path)) throw new Error("no project folder yet");
		notify = listener;
		return { on() {}, unref() {}, close() { notify = undefined; } };
	});
	syncBuiltinESMExports();
	t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
	const presence = createPresence(kit, createMainDuty(kit));
	t.after(() => {
		presence.stop();
		watch.mock.restore();
		syncBuiltinESMExports();
		fs.rmSync(root, { recursive: true, force: true });
	});
	presence.keepFresh();
	const advance = (ms: number) => { t.mock.timers.tick(ms); return presence.settled(); };
	const reports = () => herdr.commands("pane", "report-metadata").length;
	return { root, file, herdr, presence, advance, reports, notify: () => notify, step: () => pane.tokens.sb_step };
}

test("after the first step, a second atomic board write reaches the pane in one debounce without a directory event", async (t) => {
	const w = rig(t);
	fs.mkdirSync(join(w.root, "trainboard", project), { recursive: true });
	await w.presence.publish();
	writeBoard(w.root, board("assemble"));
	w.notify()!("rename", `${code}/board.json`);
	await w.advance(debounce);
	assert.equal(w.step(), "\uF04B assemble");
	writeBoard(w.root, board("full-check")); // no second event before the deadline (train-tokens.test.ts:112)
	await w.advance(debounce - 1);
	assert.equal(w.step(), "\uF04B assemble");
	await w.advance(1);
	assert.equal(w.step(), "\uF04B full-check");
	assert.equal(w.reports(), 3, "initial, assemble, full-check");
});

test("writes during a held report queue one reread of the latest step, even before the project can be watched", async (t) => {
	const w = rig(t), entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
	w.herdr.paneReportHook = () => { entered.resolve(); return release.promise; };
	const first = w.presence.publish();
	await entered.promise;
	writeBoard(w.root, board("assemble"));
	t.mock.timers.tick(debounce - 1);
	writeBoard(w.root, board("full-check"));
	t.mock.timers.tick(1);
	release.resolve();
	await first;
	await w.presence.settled();
	assert.equal(w.step(), "\uF04B full-check");
	assert.equal(w.reports(), 2, "the burst does not postpone or multiply the queued publish");
});

test("only the train's own board nudges it; external changes, the safety refresh and stop still work", async (t) => {
	const w = rig(t);
	writeBoard(w.root, board("assemble"));
	await w.presence.publish();
	await w.advance(debounce);
	const before = w.reports();
	writeBoard(w.root, { ...board("land"), code: "2026-11-06-n" });
	writeBoard(w.root, { ...board("land"), project: "other" });
	writeBoard(join(w.root, "other"), board("land"));
	w.notify()!("rename", "2026-11-06-n/board.json");
	await w.advance(debounce);
	assert.equal(w.reports(), before);
	fs.writeFileSync(w.file, JSON.stringify(board("merge")));
	w.notify()!("rename", `${code}/board.json`);
	await w.advance(debounce);
	assert.equal(w.step(), "\uF04B merge");
	fs.writeFileSync(w.file, JSON.stringify(board("land")));
	await w.advance(refresh - 3 * debounce - 1);
	assert.equal(w.reports(), before + 1, "no idle publishing");
	await w.advance(1);
	assert.equal(w.step(), "\uF04B land");
	writeBoard(w.root, board("assemble"));
	w.presence.stop();
	assert.equal(w.notify(), undefined);
	await w.presence.clear();
	const stopped = w.reports();
	writeBoard(w.root, board("full-check"));
	await w.advance(refresh);
	assert.equal(w.reports(), stopped, "no pending timer, write subscription or refresh after stop");
	assert.equal(w.step(), undefined);
});

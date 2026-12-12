import assert from "node:assert/strict";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { opener, type Opened } from "../src/opener.ts";
import { CarBook } from "../src/server/carbook.ts";
import { CarNotices, type Intercom } from "../src/server/carnotices.ts";
import { carsReply, runGit, type Cars } from "../src/server/carops.ts";
import { noteTrains } from "../src/server/trainnote.ts";
import { noticeStatus } from "../src/train/cars.ts";
import { World } from "./fakes.ts";
import { appBase, carWorld, COORD, git, INTEG, repo, startOf, TRAIN } from "./train-car-rig.ts";
import { CODE, slip } from "./train-fixtures.ts";

const URL = "ssh://forgejo@git.example.test:2222/team/acme.git";

async function setup(t: { after(fn: () => void | Promise<void>): void }, realOpen = false) {
	const w = carWorld();
	t.after(w.done);
	const r = repo(w);
	git(w.checkout, "remote", "remove", "origin");
	w.rewrites.push([URL, r.remote]);
	const pin = { project: "acme", checkout: w.checkout, app: "web", base: "develop", url: URL, knownHosts: join(w.root, "trusted-hosts"), identity: join(w.root, "trusted-client.pub") };
	let checkout: string | undefined = w.checkout, authFails = false, resolveFails = false, opens = 0, afterFetch: (() => void) | undefined;
	const gitIdentity = new Map<string, { meta: string; top: string }>();
	const calls: { args: string[]; ssh?: string }[] = [];
	const deps = {
		...w.deps,
		checkoutOf: async () => checkout,
		proofPolicy: { kind: "ready" as const, entries: [pin] },
		git: async (cwd: string, args: string[], env?: Record<string, string>, mode?: "proof") => {
			calls.push({ args, ...(env?.GIT_SSH_COMMAND ? { ssh: env.GIT_SSH_COMMAND } : {}) });
			if (authFails && args.includes("ls-remote")) throw Object.assign(new Error("Permission denied (publickey)."), { code: 128 });
			if (resolveFails && args.includes(`${r.local}^{commit}`)) throw Object.assign(new Error("git object read failed"), { code: 128 });
			const identity = gitIdentity.get(cwd);
			if (identity && args.includes("--show-toplevel")) {
				const output = [...(args.includes("--absolute-git-dir") ? [identity.meta] : []), identity.top, ...(args.includes("--is-inside-work-tree") ? ["true"] : [])];
				const records = `${output.join("\n")}\n`;
				return mode === "proof" ? records : records.trim();
			}
			const out = await w.deps.git(cwd, args, env, mode);
			if (args.includes("fetch")) afterFetch?.();
			return out;
		},
	};
	const book = new CarBook(deps);
	const call = (request: Record<string, unknown>) => carsReply({ book } as Cars, request as never);
	const register = async (session: string, pid: number, pane: string) => (await call({ cmd: "cars-register", session, pid, pane, started: startOf(pid) }))?.secret;
	const integrator = await register(INTEG, 111, "wA:p1");
	let train = realOpen ? undefined : await register(TRAIN, 222, "wA:p2");
	let productionOpen: ReturnType<typeof opener> | undefined;
	const handed: string[] = [];
	if (realOpen) {
		const world = new World();
		t.after(() => world.stopAll());
		world.herdr.workspace("wA").worktree = { checkout_path: w.checkout };
		world.autoMains();
		const sender = world.agent({ id: INTEG, name: "integ acme", pane: "wA:p1", tab: "wA:t1" });
		await sender.start();
		productionOpen = opener({ run: world.herdr.runFor(sender.pane), workspaceId: "wA", cwd: w.checkout, sleep: async () => { await new Promise((resolve) => setTimeout(resolve, 2)); }, sessions: () => world.broker.sessionList(), send: async (_to, message) => { handed.push(message); return { status: "sent" }; }, tower: () => ({ id: "tower", name: "tower" }) });
	}
	const note = noteTrains(productionOpen ?? (async (input) => {
		const id = { project: /^project: (.+)$/m.exec(input.request)?.[1] ?? "acme", code: CODE };
		const opened = { tab: "wA:t2", pane: "wA:p2", main: TRAIN, sender: INTEG, train: id };
		if (opens) return { ...opened, repeated: true };
		await input.beforeTrain?.({ id, ...(checkout === undefined ? {} : { checkout }), sender: INTEG, request: input.request });
		opens++;
		return opened;
	}), { cars: book, checkout: async () => checkout, error: () => {} });
	const open = (project = "acme", app = "web", base = "develop", car = "web", fields: Record<string, string> = {}) => note({ role: "train", sender: "integ acme", request: `project: ${project}\ncode: ${CODE}\napp: ${app}\nbase: ${base}\n\n${slip({ car, head: r.local, ...fields })}` });
	const registerOpened = async (opened: Opened) => {
		w.looks.set(opened.main, { ...w.looks.get(TRAIN)!, id: opened.main, pane: opened.pane, train: opened.train });
		w.panes.set(opened.pane, { role: "train", train: opened.train });
		train = await register(opened.main, 222, opened.pane);
	};
	const receive = (project = "acme", app = "web", head = r.local, block = slip({ car: app, head })) => {
		book.noteForward({ fwd: "one", from: COORD, to: [INTEG], text: block });
		return call({ cmd: "cars-set", secret: integrator, state: "received", car: { project, head }, fields: { train: CODE, departs: "next train" } });
	};
	const landed = (commit: string) => call({ cmd: "cars-set", secret: train, state: "landed", car: { head: r.local }, fields: { commit, version: "develop" } });
	const recover = (head: string, state: "landed" | "returned", fields: Record<string, string>) => call({ cmd: "cars-set", secret: integrator, state, car: { project: "acme", head }, fields });
	return { w, r, book, pin, calls, note, open, receive, landed, recover, gitIdentity, handed, registerOpened, afterFetch: (fn: () => void) => { afterFetch = fn; }, opens: () => opens, checkout: (path: string | undefined) => { checkout = path; }, authFails: (on: boolean) => { authFails = on; }, resolveFails: (on: boolean) => { resolveFails = on; } };
}

test("a checkout without origin uses pinned proof for both receipt and landed notice", async (t) => {
	const x = await setup(t, true);
	const receipt = await x.receive();
	assert.equal(receipt?.ok, true, receipt?.error ?? "receipt failed");
	assert.equal(receipt?.unchecked, undefined, "a receipt must be independently checked");
	const opened = await x.open();
	assert.equal(opened.sender, INTEG);
	assert.ok(x.handed[0]?.endsWith(slip({ head: x.r.local })), "production opener hands off the full received slip");
	await x.registerOpened(opened);
	x.checkout(undefined);
	assert.equal((await x.open()).repeated, true, "a replay neither needs new proof nor replaces the held proof");
	x.checkout(x.w.checkout);
	const messages: { to: string; text: string; delivered: boolean }[] = [];
	let delivered = false;
	const broker: Intercom = {
		listSessions: async () => [{ id: COORD }],
		send: async (to, { text, messageId }) => {
			messages.push({ to, text, delivered });
			return { id: messageId ?? "id", delivered: true, delivery: delivered ? "socket_delivered" : "queued" };
		},
	};
	const sender = new CarNotices({ book: x.book, now: x.w.now, intercom: () => broker, tower: () => "tower" });
	await sender.tick();
	assert.equal(noticeStatus(x.book.read("acme")[0]?.notice, "received").kind, "pending");
	const failed = await x.landed(x.r.local);
	assert.equal(failed?.ok, false, "the new commit is not yet on the base");
	await sender.tick();
	assert.ok(!messages.some(({ text }) => text.includes("] landed in ")));
	git(x.w.work, "switch", "-c", "proof/fixture-base", x.r.pushed);
	git(x.w.work, "merge", "--no-ff", "--no-edit", x.r.local);
	const merged = git(x.w.work, "rev-parse", "HEAD");
	assert.notEqual(merged, x.r.local);
	git(x.w.work, "push", "origin", "HEAD:develop");
	const landed = await x.landed(merged);
	assert.equal(landed?.ok, true, landed?.error ?? "landing failed");
	await sender.tick();
	assert.equal(noticeStatus(x.book.read("acme")[0]?.notice, "landed").kind, "pending", "queued is not delivered");
	delivered = true;
	x.w.tick(30_000);
	await sender.tick();
	assert.equal(noticeStatus(x.book.read("acme")[0]?.notice, "landed").kind, "delivered");
	assert.ok(messages.some(({ to, text, delivered }) => delivered && to === COORD && text.includes(`] landed in develop, your commit is ${merged}`)));
	const network = x.calls.filter(({ args }) => args.includes("ls-remote") || args.includes("fetch"));
	assert.equal(network.length, 6);
	for (const call of network) {
		assert.ok(call.args.includes(URL));
		assert.ok(call.ssh?.includes(`UserKnownHostsFile=${x.pin.knownHosts}`));
		assert.ok(call.ssh?.includes(x.pin.identity));
	}
});

test("a pinned receipt refuses failed auth and already-landed heads, writes no receipt, then recovers", async (t) => {
	const x = await setup(t);
	x.authFails(true);
	assert.match((await x.receive())?.error ?? "", /Permission denied/);
	assert.equal(x.book.pending().length, 0);
	x.authFails(false);
	x.resolveFails(true);
	assert.match((await x.receive())?.error ?? "", /git object read failed/);
	assert.equal(x.book.pending().length, 0);
	x.resolveFails(false);
	assert.match((await x.receive("acme", "web", x.r.pushed))?.error ?? "", /already/);
	assert.equal(x.book.pending().length, 0);
	assert.equal((await x.receive())?.ok, true);
});

test("pinned landing recovery requires a receipt on the opened manifest", async (t) => {
	const x = await setup(t);
	assert.equal((await x.receive())?.ok, true);
	git(x.w.work, "commit", "--allow-empty", "-m", "unlisted fixture car");
	const unlisted = git(x.w.work, "rev-parse", "HEAD");
	assert.equal((await x.receive("acme", "web", unlisted))?.ok, true);
	await x.open();
	x.w.gone(TRAIN);
	const callsAtOpen = x.calls.length;
	const rejected = await x.recover(unlisted, "landed", { commit: x.r.pushed, version: "develop" });
	assert.match(rejected?.error ?? "", /requires a car in the opened manifest/);
	assert.equal(x.calls.length, callsAtOpen, "the unrelated car never reaches transport");
	assert.ok(!x.book.read("acme").some(({ file }) => file.car.head === unlisted && file.states.some(({ state }) => state === "landed")));
	assert.equal((await x.recover(unlisted, "returned", { reason: "Not on this train" }))?.ok, true, "non-landing recovery remains available");
	assert.equal((await x.recover(x.r.local, "landed", { commit: x.r.pushed, version: "develop" }))?.ok, true, "the listed car can use recovery proof");
});

test("pinned receipt and open reject multiple definitions of the bound app in either order", async (t) => {
	const x = await setup(t), configured = { name: "web", dir: ".", integration: { base: "develop" } }, conflict = { ...configured, dir: "another", integration: { base: "other" } };
	const set = (...apps: unknown[]) => writeFileSync(join(x.w.checkout, ".straw-boss", "apps.json"), JSON.stringify({ apps }));
	const rows = [[configured, conflict], [conflict, configured]];
	for (const apps of rows) {
		set(...apps);
		assert.match((await x.receive())?.error ?? "", /exactly one definition/);
		assert.equal(x.book.pending().length, 0);
	}
	assert.ok(!x.calls.some(({ args }) => args.includes("ls-remote") || args.includes("fetch")));
	set(configured);
	assert.equal((await x.receive())?.ok, true);
	for (const apps of rows) {
		set(...apps);
		await assert.rejects(x.open(), /exactly one definition/);
		assert.equal(x.opens(), 0);
	}
});

test("a pinned receipt is refused when the fresh workspace observation changes after fetch", async (t) => {
	const x = await setup(t);
	x.afterFetch(() => { x.w.looks.get(INTEG)!.workspace = "wB"; });
	assert.match((await x.receive())?.error ?? "", /workspace binding changed/);
	assert.equal(x.book.pending().length, 0);
});

test("pinned receipt requires one parsed slip per car head, with no slip problems", async (t) => {
	const x = await setup(t), block = slip({ head: x.r.local });
	for (const text of [`${block}\n\n${block}`, `${block}\napp: conflicting-app`]) {
		assert.match((await x.receive("acme", "web", x.r.local, text))?.error ?? "", /one unambiguous forwarded slip/);
		assert.equal(x.book.pending().length, 0);
	}
	assert.ok(!x.calls.some(({ args }) => args.includes("ls-remote") || args.includes("fetch")));
});

test("a pinned project, checkout, app, or base mismatch cannot fall back", async (t) => {
	const x = await setup(t);
	assert.equal((await x.receive("other"))?.ok, false, "canonical checkout under another name");
	assert.equal((await x.receive("acme", "other"))?.ok, false, "wrong forwarded app");
	appBase(x.w, "main");
	assert.equal((await x.receive())?.ok, false, "wrong repository base");
	appBase(x.w);
	x.checkout(x.w.work);
	assert.equal((await x.receive())?.ok, false, "bound project from a different checkout");
	x.checkout(undefined);
	assert.equal((await x.receive())?.ok, false, "missing workspace evidence, no pane fallback");
	await assert.rejects(x.open(), /workspace|checkout/);
	assert.equal(x.opens(), 0);
	x.checkout(x.w.checkout);
	await assert.rejects(x.open("other"), /binding|project|checkout/);
	await assert.rejects(x.open("acme", "web", "main"), /base|branch/);
	await assert.rejects(x.open("acme", "web", "develop+next"), /base|branch/);
	await assert.rejects(x.open("acme", "web", "develop", "other"), /car slip|app/);
	await assert.rejects(x.note({ role: "train", sender: INTEG, request: `project: acme\ncode: ${CODE}\nApp: web\nbase: develop\n\n${slip({ head: x.r.local })}` }), /manifest header/);
	assert.equal(x.opens(), 0);
	assert.ok(!x.calls.some(({ args }) => args.includes("ls-remote") || args.includes("fetch")), "no transport for mismatched contexts");
});

test("a ledger replay registers the train with a fresh book but does not reacquire proof", async (t) => {
	const x = await setup(t);
	const book = new CarBook({ ...x.w.deps, proofPolicy: { kind: "ready", entries: [x.pin] } });
	const train = { project: "unrelated", code: CODE };
	const ledgerResult = { train, tab: "wA:t2", pane: "wA:p2", main: TRAIN, sender: INTEG, repeated: true as const };
	const note = noteTrains(async () => ledgerResult, { cars: book, checkout: async () => assert.fail("replay must not reread the checkout"), error: (_, message) => assert.fail(message) });
	const request = `project: ${train.project}\ncode: ${CODE}\napp: web\nbase: develop\n\n${slip({ head: x.r.local })}`;
	assert.deepEqual(await note({ role: "train", sender: INTEG, request }), ledgerResult);
	const record = book.trainOf(train.project, train.code);
	assert.equal(record?.session, TRAIN);
	assert.deepEqual(record?.heads, [x.r.local]);
	assert.equal(record?.url, undefined);
	assert.equal(record?.proof, undefined);
});

test("a pinned train needs the same complete slip that its integrator received", async (t) => {
	const x = await setup(t);
	assert.equal((await x.receive())?.ok, true);
	await assert.rejects(x.open("acme", "web", "develop", "web", { auth: '"different fixture text"' }), /complete slip.*forwarded receipt/);
	assert.equal(x.opens(), 0);
	await x.open();
	assert.equal(x.opens(), 1);
});

test("pinned proof requires the app directory to belong to the canonical checkout's repository", async (t) => {
	const x = await setup(t);
	const appDir = (dir: string) => writeFileSync(join(x.w.checkout, ".straw-boss", "apps.json"), JSON.stringify({ apps: [{ name: "web", dir, integration: { base: "develop" } }] }));
	symlinkSync(x.w.work, join(x.w.checkout, "linked"), "dir");
	mkdirSync(join(x.w.checkout, "nested"));
	git(join(x.w.checkout, "nested"), "init", "-q");
	for (const dir of ["../", "linked", "nested", "absent", "absent/.."]) {
		appDir(dir);
		assert.match((await x.receive())?.error ?? "", /app belongs to the pinned checkout/, dir);
		assert.equal(x.book.pending().length, 0);
		assert.ok(!x.calls.some(({ args }) => args.includes("ls-remote") || args.includes("fetch")), "unknown membership does not reach the network");
	}
	mkdirSync(join(x.w.checkout, "packages/web"), { recursive: true });
	appDir("packages/web");
	assert.equal((await x.receive())?.ok, true, "a regular directory within the same repository is supported");
	for (const dir of ["linked", "absent/../packages/web"]) {
		appDir(dir);
		await assert.rejects(x.open(), /app belongs to the pinned checkout/);
		assert.equal(x.opens(), 0);
	}
});

test("an app with different Git metadata must not use the checkout's proof even if both report the same worktree", async (t) => {
	const x = await setup(t), app = join(x.w.checkout, "app");
	mkdirSync(app);
	writeFileSync(join(x.w.checkout, ".straw-boss", "apps.json"), JSON.stringify({ apps: [{ name: "web", dir: "app", integration: { base: "develop" } }] }));
	const different = { meta: join(x.w.work, ".git"), top: x.w.checkout };
	x.gitIdentity.set(app, different);
	assert.match((await x.receive())?.error ?? "", /app belongs to the pinned checkout/);
	assert.equal(x.book.pending().length, 0);
	assert.ok(!x.calls.some(({ args }) => args.includes("ls-remote") || args.includes("fetch")));
	x.gitIdentity.delete(app);
	assert.equal((await x.receive())?.ok, true);
	x.gitIdentity.set(app, different);
	await assert.rejects(x.open(), /app belongs to the pinned checkout/);
	assert.equal(x.opens(), 0);
});

test("the Git reader rejects invalid UTF-8 only in strict proof mode and preserves valid path bytes", async (t) => {
	const w = carWorld();
	t.after(w.done);
	const fixture = join(w.root, "bytes.gitconfig"), args = ["config", "--file", fixture, "--get", "fixture.value"];
	const put = (value: Uint8Array) => writeFileSync(fixture, Buffer.concat([Buffer.from('[fixture]\nvalue="'), value, Buffer.from('"\n')]));
	const value = "/a/\uFFFD ";
	put(Buffer.from(value));
	assert.equal(await runGit(w.root, args, {}, "proof"), `${value}\n`);
	put(Buffer.concat([Buffer.from("/a/"), Buffer.from([0xff]), Buffer.from(" ")]));
	await assert.rejects(runGit(w.root, args, {}, "proof"), /not valid UTF-8/);
	assert.equal(await runGit(w.root, args), value.trim(), "legacy decoding remains unchanged");
});

test("pinned proof preserves path whitespace in both Git identity records", { skip: process.platform === "win32" }, async (t) => {
	const x = await setup(t), app = join(x.w.checkout, "app"), distinctRoot = `${x.w.checkout} `;
	mkdirSync(app);
	mkdirSync(distinctRoot);
	writeFileSync(join(x.w.checkout, ".straw-boss", "apps.json"), JSON.stringify({ apps: [{ name: "web", dir: "app", integration: { base: "develop" } }] }));
	x.gitIdentity.set(app, { meta: join(x.w.checkout, ".git"), top: distinctRoot });
	assert.match((await x.receive())?.error ?? "", /app belongs to the pinned checkout/);
	assert.equal(x.book.pending().length, 0);
	assert.ok(!x.calls.some(({ args }) => args.includes("ls-remote") || args.includes("fetch")));
	x.gitIdentity.delete(app);
	assert.equal((await x.receive())?.ok, true);
	x.gitIdentity.set(app, { meta: join(x.w.checkout, ".git"), top: distinctRoot });
	await assert.rejects(x.open(), /app belongs to the pinned checkout/);
	assert.equal(x.opens(), 0);
});

test("pinned proof recognizes a declaration-only Git-escaped submodule path", async (t) => {
	const x = await setup(t);
	writeFileSync(join(x.w.checkout, ".straw-boss", "apps.json"), JSON.stringify({ apps: [{ name: "web", dir: "parts\tweb", integration: { base: "develop" } }] }));
	writeFileSync(join(x.w.checkout, ".gitmodules"), '[submodule "web"]\n\tpath = "parts\\tweb"\n');
	assert.match((await x.receive())?.error ?? "", /does not support a submodule/);
	assert.equal(x.book.pending().length, 0);
});

test("pinned proof refuses an index-only submodule even if its path includes a tab", async (t) => {
	const x = await setup(t), dir = "parts\tweb";
	writeFileSync(join(x.w.checkout, ".straw-boss", "apps.json"), JSON.stringify({ apps: [{ name: "web", dir, integration: { base: "develop" } }] }));
	git(x.w.checkout, "update-index", "--add", "--cacheinfo", `160000,${x.r.pushed},${dir}`);
	assert.match((await x.receive())?.error ?? "", /submodule/);
	assert.equal(x.book.pending().length, 0);
});

test("pinned proof refuses a submodule but leaves unrelated checkouts on the legacy path", async (t) => {
	const x = await setup(t);
	writeFileSync(join(x.w.checkout, ".straw-boss", "apps.json"), JSON.stringify({ apps: [{ name: "web", dir: "parts/web", integration: { base: "develop" } }] }));
	writeFileSync(join(x.w.checkout, ".gitmodules"), '[submodule "web"]\n\tpath = parts/web\n\turl = https://git.example.test/team/web.git\n');
	assert.match((await x.receive())?.error ?? "", /submodule/);
	assert.equal(x.book.pending().length, 0);
	x.checkout(x.w.work);
	const other = await x.receive("unrelated");
	assert.equal(other?.ok, true);
	assert.match(String(other?.unchecked), /was not checked/);
});

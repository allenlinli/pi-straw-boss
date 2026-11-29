import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { fieldsOf } from "../src/header.ts";
import { HEAD_TOWER_TOOLS, RUN_TOWER_TOOLS } from "../src/runallow.ts";
import { headHost, type HeadPort, headTool } from "../src/server/headtools.ts";
import { callTowerParameters } from "../src/link/waitcall.ts";
import { headSendParameters } from "../src/runhead.ts";
import { towerReplyParameters } from "../src/runmode.ts";
import { runTool, SEND_ARGS, type ToolHost, TOOLS } from "../src/server/runtools.ts";
import { deliveryId } from "../src/server/towerseen.ts";
import { towerSendParameters } from "../src/tools.ts";

// The structure of the tower delivery design (docs/specs/2026-11-29-tower-delivery.md, (b) and (c)), held where a new path would be written: every read of a teammate's message content goes through the one trust gate, every tower
// tool is listed with what it is (a read, an act, or a send), and every send of a run's tool to a session carries a delivery id, the same for a retry of the same send and another for any other (MIDRUN4-F001, F002, F010).
// A path that bypasses the gate or the id fails here, before a review has to find it.

const root = fileURLToPath(new URL("..", import.meta.url));
const filesIn = (dir: string): string[] => readdirSync(join(root, dir)).flatMap((n) => (statSync(join(root, dir, n)).isDirectory() ? filesIn(join(dir, n)) : n.endsWith(".ts") ? [join(dir, n)] : []));
const lines = (file: string) => readFileSync(join(root, file), "utf8").split("\n");

/**
 * Where the content of the link inbox and of a device's thread is read from the ally port (`ally.waiting`, `ally.thread`), and why each is no bypass of the gate. A read that hands content on is wrapped in the gate on its line
 * (`ledger.admit`, `ledger.visible`, allyledger.ts); one that keeps ids only says so (`.map((x) => x.id)`); the port itself passes the reads on to the run hub. A new read fails until it goes through the gate.
 */
const READS: Record<string, { gate: RegExp; why: string }[]> = {
	"src/server/runs.ts": [
		{ gate: /ledger\.admit\(ws, identity, o\.ally\?\.waiting\(identity\)/, why: "devicesWaiting: the look that begins a run" },
		{ gate: /o\.ally\?\.waiting\(identity\).*\.map\(\(x\) => x\.id\)/, why: "beginAlly: the ids it was admitted for, read again" },
		{ gate: /ledger\.admit\(a\.svc\.ref\.workspace, identity, \(o\.ally\?\.waiting\(identity\)/, why: "itemsOf: the brief's items, the poll, the tools, the asks" },
		{ gate: /ledger\.visible\(a\.svc\.ref\.workspace, a\.rec\.device, o\.ally\.thread\(a\.rec\.device\)/, why: "threadOf: the brief's thread" },
	],
	"src/server/allyledger.ts": [{ gate: /d\.ally\?\.waiting\(identity\).*\.map\(\(x\) => x\.id\)/, why: "sweep: the ids the holder lists" }],
	"src/server/towers.ts": [
		{ gate: /thread: \(device\) => o\.ally!\.thread\(device\),/, why: "the port the run hub reads through" },
		{ gate: /return \[\.\.\.o\.ally!\.waiting\(identity\), \.\.\.answers\]/, why: "the port the run hub reads through" },
	],
};
const READ = /\bally[!?]?\.(waiting|thread)\(/;

test("MIDRUN4-F001 (I5): every read of a teammate's message content from the ally port goes through the trust gate, or keeps ids only", () => {
	const found = new Map<string, string[]>();
	for (const file of filesIn("src")) for (const line of lines(file)) if (READ.test(line)) found.set(file, [...(found.get(file) ?? []), line.trim()]);
	assert.deepEqual([...found.keys()].sort(), Object.keys(READS).sort(), "a file reads the ally port that the list does not name: route it through ledger.admit or ledger.visible (allyledger.ts)");
	for (const [file, reads] of found) {
		const allowed = READS[file]!;
		assert.equal(reads.length, allowed.length, `${file} reads the ally port ${reads.length} times, the list names ${allowed.length}: ${reads.join("\n")}`);
		for (const line of reads) assert.ok(allowed.some((a) => a.gate.test(line)), `${file}: a read of the ally port that is not through the gate: ${line}`);
	}
	// What the holder lists reaches the port only through allyport.ts, which maps each message once, its id kept.
	assert.match(lines("src/server/allyport.ts").join("\n"), /thread: \(device\) => .*\(\{ dir: r\.dir, at: r\.at, id: r\.id,/);
});

/**
 * Every tool a run of any kind may call, with what it does to a session: `read` sends nothing and settles nothing; `act` changes something here through a ledger of its own (the opener's, the board's, the holder's), with no
 * message under a delivery id; `send` writes to a session and carries a delivery id; `link` goes over Straw Link to a device, whose holder reads no delivery id (docs/how-it-works.md, Limits: left open). A new tool fails until it is named.
 */
const KINDS: Record<string, readonly ("read" | "act" | "send" | "link")[]> = {
	boss_status: ["read"], tower_list: ["read"], board_read: ["read"], boss_server: ["read", "act"], tower_memory: ["read", "act"], boss_close_main: ["read", "act"], boss_revive_main: ["read", "act"], link_request: ["act"], ally_escalate: ["act"],
	call_tower: ["send"], tower_reply: ["send"], tower_send: ["send", "link"], boss_open_main: ["act", "send"],
	tower_done: ["act"], boss_wait_ask: ["act"], boss_auto: ["act"], ledger_sweep: ["act"],
};

test("MIDRUN4-F010: every tower tool of a run is named with what it does, and every send of a run's tool to a session carries a delivery id", () => {
	assert.deepEqual(Object.keys(KINDS).sort(), [...new Set([...TOOLS, ...RUN_TOWER_TOOLS, ...HEAD_TOWER_TOOLS])].sort());
	// The send calls of the tools' code: each names the delivery id on its line. One without fails here.
	const SENDS = /\b(?:host\.)?reach\.(post|towerSend|callTower|forward|answerHead)\(/;
	const sends = ["src/server/runtools.ts", "src/server/headtools.ts"].flatMap((file) => lines(file).filter((l) => SENDS.test(l)).map((l) => ({ file, line: l.trim() })));
	assert.equal(sends.length, 6, sends.map((s) => s.line).join("\n"));
	for (const s of sends) assert.match(s.line, /\bdlv\b/, `${s.file}: a send without its delivery id: ${s.line}`);
	// The sends over Straw Link are the ones the holders' protocol does not dedupe (left open): a new one is counted here.
	const linkSends = lines("src/server/runtools.ts").filter((l) => /host\.link\(\{ op: "send"/.test(l));
	assert.equal(linkSends.length, 1, linkSends.join("\n"));
});

// --- the delivery id of each send, run through the tools ----------------------------------------------------------------------------------------------------------

const TURN = "0123456789abcdef", SLIP = "fedcba9876543210", MAIN = { id: "01a21221-b15a-75be-8619-f7ab0167be41", name: "work-on" };
const beta = { workspace_id: "wB", label: "Beta", tokens: { tower: "sb-tower-wb" } };
/** A tool host whose sends are recorded with the delivery id each carried; the run took `TURN` and the slip `SLIP`, and `deliveryOf` is the hub's (runs.ts): the first event the run took, with what the send is. */
const hostOf = () => {
	const ids: (string | undefined)[] = [];
	const net = { sessions: [{ id: MAIN.id, name: MAIN.name }, { id: "sb-tower-wb", name: "tower · Beta" }], ps: [], all: [beta] };
	const took = new Set([TURN, SLIP]);
	const reach = {
		read: async () => net,
		callTower: async (_m: string, _w: string | undefined, _r: boolean, _why: unknown, extra: { dlv?: string }) => (ids.push(extra.dlv), { text: "sent", details: { towerId: "sb-tower-wb" } }),
		towerSend: async (_m: string, _w: string | undefined, _r: boolean, stamped: { dlv?: string }) => (ids.push(stamped.dlv), { text: "sent", details: { results: [{ id: "sb-tower-wb", status: "sent" }] } }),
		post: async (...a: unknown[]) => (ids.push((a[7] as { dlv?: string }).dlv), { status: "sent" }),
		answerHead: async (_m: string, _id: string, dlv?: string) => (ids.push(dlv), { status: "sent", name: "head" }),
		forward: async (_t: string, _m: string, extra: { dlv?: string }) => (ids.push(extra.dlv), { status: "sent", name: "tower · Beta" }),
	};
	const host = {
		reach, who: { id: "run-1", workspace: "wA", kind: "local", pane: "p" }, identity: "sb-tower-wa", label: "Alpha", now: () => 1_000_000, expect() {}, decided() {}, noteForward() {},
		took: (id: unknown) => (typeof id === "string" && took.has(id) ? { id, from: MAIN.id, slip: id === SLIP, wait: false } : undefined),
		forwardEvent: (id: string) => (id === SLIP ? { id: SLIP, from: MAIN.id, text: "[straw net from=work-on id=x role=main kind=call_tower scope=tower to=x reply=none why=shared] the slip" } : undefined),
		copiesOf: () => [], headAsked: () => true, headEvents: () => [TURN],
		deliveryOf: (events: readonly string[], send: string) => ((id) => (id ? deliveryId(id, send) : undefined))(events.find((x) => took.has(x))),
	} as unknown as ToolHost;
	const asks: { id: string; dlv?: string }[] = [];
	const head: HeadPort = {
		ensureTower: async () => ({ id: "sb-tower-wb", opened: false }), closeAsk() {}, checkSupersedes() {}, relay: () => undefined, boss: () => undefined, auto: () => ({ text: "" }),
		openAsk: (d) => ((had) => had ? { ...had, again: true as const } : (asks.push({ id: `H${asks.length + 1}`, ...(d.dlv ? { dlv: d.dlv } : {}) }), asks.at(-1)!))(d.dlv ? asks.find((a) => a.dlv === d.dlv) : undefined),
	};
	return { host, head: headHost(host, head), ids, asks };
};
const SENDS: { name: string; call: (h: ReturnType<typeof hostOf>, message: string) => Promise<unknown> }[] = [
	{ name: "call_tower", call: (h, message) => runTool(h.host, "local", "call_tower", { message, workspace: "wB" }, { turn: TURN }) },
	{ name: "tower_send {workspace}", call: (h, message) => runTool(h.host, "local", "tower_send", { message, workspace: "wB" }, { turn: TURN }) },
	{ name: "tower_send {forward}", call: (h, message) => runTool(h.host, "local", "tower_send", { message, ...(message === "A" ? { workspace: h.ids.length ? "Beta" : "wB" } : {}), forward: SLIP }, { turn: TURN }) },
	{ name: "tower_reply", call: (h, message) => runTool(h.host, "local", "tower_reply", { to: MAIN.id, message }, { turn: TURN }) },
	{ name: "tower_reply {event}", call: (h, message) => runTool(h.host, "local", "tower_reply", { to: MAIN.id, message, event: TURN }) },
	{ name: "tower_send {head}", call: (h, message) => runTool(h.host, "local", "tower_send", { head: true, inReplyTo: "H1", message }, { turn: TURN }) },
	{ name: "the head's tower_send", call: (h, message) => headTool(h.head, "tower_send", { workspace: "Beta", message }, { turn: TURN }) },
];

test("MIDRUN4-F010 (I4): each send of a run's tools that settles an event carries a delivery id; the same send again carries the same, and another send of the same event another", async () => {
	for (const { name, call } of SENDS) {
		const h = hostOf();
		await call(h, "A");
		await call(h, "A");
		await call(h, "B");
		const [one, two, three] = h.ids;
		assert.match(String(one), /^[0-9a-f]{16}$/, `${name}: a delivery id`);
		assert.equal(two, one, `${name}: the same send, the same id`);
		assert.notEqual(three, one, `${name}: another send, another id`);
	}
});

/** The schema of each tool `SEND_ARGS` names, as the model is given it: a tower run's `call_tower` (which may leave `why` out) on a computer with Straw Link (so `worker` is in it). */
const SCHEMAS: Record<keyof typeof SEND_ARGS, { properties: Record<string, { type?: string; anyOf?: { const?: unknown }[] }> }> = { tower_send: towerSendParameters(), tower_reply: towerReplyParameters(), call_tower: callTowerParameters(true, true), head_tower_send: headSendParameters() };
/** Each tool's send with one argument set: the base arguments of a send that settles the run's turn, the argument added. */
const WITH: Record<keyof typeof SEND_ARGS, (h: ReturnType<typeof hostOf>, arg: Record<string, unknown>) => Promise<unknown>> = {
	tower_send: (h, arg) => runTool(h.host, "local", "tower_send", { message: "A", workspace: "wB", ...arg }, { turn: TURN }),
	tower_reply: (h, arg) => runTool(h.host, "local", "tower_reply", { to: MAIN.id, message: "A", ...arg }, { turn: TURN }),
	call_tower: (h, arg) => runTool(h.host, "local", "call_tower", { message: "A", workspace: "wB", ...arg }, { turn: TURN }),
	head_tower_send: (h, arg) => headTool(h.head, "tower_send", { workspace: "Beta", message: "A", ...arg }, { turn: TURN }),
};
/** Two values an argument can take, read off its schema: a boolean's two, the first two literals of a union, two ask ids for text. */
const twoOf = (p: { type?: string; anyOf?: { const?: unknown }[] }): unknown[] => (p.type === "boolean" ? [false, true] : p.anyOf ? p.anyOf.slice(0, 2).map((x) => x.const) : p.type === "string" ? ["H1", "H2"] : []);

test("MIDRUN5-F010 (I4): every argument of a settling send is named with what it is to the delivery id, read off the tool's schema, and each flag of the header is in the id", async () => {
	for (const [tool, schema] of Object.entries(SCHEMAS) as [keyof typeof SEND_ARGS, (typeof SCHEMAS)[keyof typeof SEND_ARGS]][]) {
		assert.deepEqual(Object.keys(SEND_ARGS[tool]).sort(), Object.keys(schema.properties).sort(), `${tool}: name each argument in SEND_ARGS (runtools.ts) as text, target, event, flag, or apart`);
		for (const [arg, what] of Object.entries(SEND_ARGS[tool])) {
			if (what !== "flag" && arg !== "basis") continue;
			const values = twoOf(schema.properties[arg]!);
			assert.equal(values.length, 2, `${tool}.${arg}: two values from its schema`);
			const h = hostOf();
			for (const value of values) await WITH[tool](h, { [arg]: value });
			const [one, two] = h.ids;
			assert.match(String(one), /^[0-9a-f]{16}$/, `${tool}.${arg}: a delivery id`);
			// A flag of the header changes how the receiver handles the message: another value is another send. `basis` the server keeps: a retry that gives another is the same send.
			if (what === "flag") assert.notEqual(two, one, `${tool}.${arg}: ${JSON.stringify(values)} are two sends, with two delivery ids`);
			else assert.equal(two, one, `${tool}.${arg}: kept by the server, so the same send`);
		}
	}
});

test("MIDRUN4-F002 (I4): the head's forward tried again goes under its first ask, and another forward of the same turn under an ask of its own", async () => {
	const h = hostOf();
	for (const message of ["run the nightly check", "run the nightly check", "and report"]) await headTool(h.head, "tower_send", { workspace: "Beta", message }, { turn: TURN });
	assert.deepEqual(h.asks.map((a) => a.id), ["H1", "H2"]);
	assert.equal(fieldsOf(`[straw net dlv=${h.ids[0]}] x`)?.dlv, h.asks[0]!.dlv, "the ask keeps the forward's delivery id");
});

test("the relative paths the structure test reads exist", () => {
	for (const file of [...Object.keys(READS), "src/server/allyport.ts", "src/server/runtools.ts", "src/server/headtools.ts"]) assert.ok(statSync(join(root, file)).isFile(), relative(root, join(root, file)));
});

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, IncomingMessage, request, ServerResponse } from 'node:http';
import { type AddressInfo, Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { startGui, type Gui } from '../src/gui.ts';
import type { Net } from '../src/net.ts';
import type { PoolRow } from '../src/pool/view.ts';
import { createGuiReadings } from '../src/server/guireadings.ts';
import { createOperateHost } from '../src/server/operatehost.ts';

const at = { address: '192.168.1.5', iface: 'en0', port: 8445, name: 'desk', host: 'desk.local', origin: 'https://desk.local:8445', peer: '192.168.1.23' };
const tailnet = { host: 'desk.tail1.ts.net:8443', login: 'me@example.com' };
type Route = 'local' | 'wifi' | 'tailscale';
interface Endpoint { port: number; headers: Record<string, string> }
function http({ port, headers }: Endpoint, path: string, body?: string) {
	return new Promise<IncomingMessage>((resolve, reject) => {
		request({ host: '127.0.0.1', port, path, headers, agent: false, method: body ? 'POST' : 'GET' }, resolve).on('error', reject).end(body);
	});
}

// Pair both simulated devices through the GUI on loopback, with no system network services.
async function paired(t: TestContext, gui: Gui): Promise<Record<Route, Endpoint>> {
	gui.access.enable(tailnet);
	const tailscale = { port: gui.remotePort, headers: { host: tailnet.host, 'tailscale-user-login': tailnet.login, cookie: '' } };
	const pair = await http(tailscale, `/${gui.token}/pair/${gui.access.pair()}`);
	pair.resume();
	assert.equal(pair.statusCode, 200);
	tailscale.headers.cookie = pair.headers['set-cookie']![0]!.split(';')[0]!;
	gui.access.lan.enable();
	const lan = createServer((req, res) => gui.lan(req, res, at));
	await new Promise<void>(done => lan.listen(0, '127.0.0.1', done));
	t.after(() => new Promise<void>(done => { lan.close(() => done()); lan.closeAllConnections(); }));
	const port = (lan.address() as AddressInfo).port, host = `${at.host}:${at.port}`;
	const phone = await http({ port, headers: { host, origin: at.origin, 'content-type': 'application/x-www-form-urlencoded' } }, '/sb-app/pair', `code=${gui.access.pair('lan', 'tile')}`);
	let html = '';
	for await (const chunk of phone) html += chunk;
	assert.ok(gui.access.lan.approve(/class="number">(\d{4})</.exec(html)![1]!));
	const wifi = { port, headers: { host, cookie: phone.headers['set-cookie']![0]!.split(';')[0]! } };
	return { local: { port: gui.port, headers: {} }, wifi, tailscale };
}

async function* frames(res: IncomingMessage, route: Route) {
	let buf = '';
	for await (const chunk of res.setEncoding('utf8')) {
		buf += chunk;
		while (buf.includes('\n\n')) {
			const end = buf.indexOf('\n\n'), raw = buf.slice(0, end);
			buf = buf.slice(end + 2);
			if (route !== 'local') assert.doesNotMatch(raw, /LOCAL-|waitsOn|blocking/, route);
			yield { event: /^event: (.*)$/m.exec(raw)?.[1] ?? 'full', data: /^data: (.*)$/m.exec(raw)![1]! };
		}
	}
	throw new Error(`${route} stream ended`);
}

// The old fields are the oracle, not a copy of the server's projection. Change fields on both
// sides of a private value to make a single-splice delta cross it; keep the board's own ticket.
function reading(revision: number, detail: number, local: boolean, box: boolean): Net {
	const first: PoolRow = { id: 'p_abcdefghij', project: 'desk', kind: 'standing', state: 'claimed', subject: `Check ${revision}`, points: 2, holder: '12345678', due: 500, until: 300, after: 2 };
	const last: PoolRow = { id: 'p_zyxwvutsrq', project: 'desk', kind: 'once', state: 'open', subject: `Ship ${revision}`, points: 1 };
	const pool: PoolRow[] = [first, last];
	if (local) {
		first.ticket = `LOCAL-${detail}`;
		first.waitsOn = [{ link: `ticket:LOCAL-${detail}`, state: 'open', blocking: true }];
		last.waitsOn = [{ link: `release:LOCAL-🧪/test@${detail}`, state: 'landed', blocking: false }];
	}
	return {
		bases: [], board: [{ session: 's', workspace: 'w', tab: 't', main: 'm', state: 'working', items: [{ t: 'Check', done: false, ticket: 'BOARD-4' }] }], pool,
		capacity: { points: 2, load1: 0, cores: 4, ready: 1, paused: 0, pool: { open: 1, claimed: 1, claimable: 0, claimedPoints: 2, standingDue: 1 } },
		...(box && { autoable: true as const }),
	};
}

test('idle publications replace both audiences’ replay and next splice baseline before any page attaches', () => {
	const pages = [false, true].map(remote => ({
		remote, res: new ServerResponse(new IncomingMessage(new Socket())), frames: [] as { data: string; event?: string }[],
	}));
	const readings = createGuiReadings((to, data, event) => pages.find(page => page.res === to)!.frames.push({ data, event }));
	readings.publish(reading(0, 0, true, false));
	readings.publish(reading(101, 101, true, false));
	for (const page of pages) {
		assert.equal(page.frames.length, 0);
		readings.attach(page.res, page.remote, true);
		assert.deepEqual(page.frames.map(f => f.event), [undefined]);
		assert.deepEqual(JSON.parse(page.frames[0]!.data), reading(101, 101, !page.remote, false));
	}
	readings.publish(reading(102, 102, true, false));
	for (const { frames, remote } of pages) {
		assert.deepEqual(frames.map(f => f.event), [undefined, 'delta']);
		const before = frames[0]!.data, [start, end, text] = JSON.parse(frames[1]!.data);
		assert.deepEqual(JSON.parse(before.slice(0, start) + text + before.slice(end)), reading(102, 102, !remote, false));
	}
});

for (const cold of ['wifi', 'tailscale', 'local'] as const) test(`pool details stay local on raw snapshots and splices, ${cold} connects first`, { timeout: 30_000 }, async t => {
	const dir = mkdtempSync(join(tmpdir(), 'sb-local-rows-'));
	writeFileSync(join(dir, 'index.html'), '<html><head></head></html>');
	let revision = 0, detail = 1, broken = false, box = false, changed!: () => void;
	const host = createOperateHost({ now: Date.now, device: () => undefined, boxes: () => [], log() {}, send: async () => {}, interval: false });
	const gui = await startGui({
		dir, pollMs: 600_000, idleMs: 600_000, pingMs: 600_000,
		read: async () => { if (broken) throw new Error('read failed'); return reading(revision, detail, true, false); },
		operateHost: { ...host, onChange(fn) { changed = fn; return () => {}; }, merge: net => box ? { ...net, autoable: true } : net },
	});
	t.after(async () => { await gui.stop(); rmSync(dir, { recursive: true, force: true }); });
	const endpoints = await paired(t, gui);
	const open = async (route: Route, delta: boolean) => {
		const res = await http(endpoints[route], `/${gui.token}/events${delta ? '?delta=1' : ''}`);
		assert.equal(res.statusCode, 200);
		const stream = frames(res, route), next = async () => (await stream.next()).value!;
		const initial = [await next(), await next()];
		assert.deepEqual(initial.map(f => f.event).sort(), ['full', 'hello']);
		let json = initial.find(f => f.event === 'full')!.data;
		const check = () => assert.deepEqual(JSON.parse(json), reading(revision, detail, route === 'local', box), route);
		check();
		return { route, close: () => res.destroy(), async update(mode: 'change' | 'private' | 'problem' | 'reset') {
			const expected = mode === 'private' && route !== 'local' ? 'view' : mode === 'problem' ? 'problem' : mode !== 'reset' && delta ? 'delta' : 'full';
			const frame = await next();
			assert.equal(frame.event, expected, `${route}: ${mode}`);
			if (frame.event === 'delta') {
				const [from, to, insert] = JSON.parse(frame.data);
				json = json.slice(0, from) + insert + json.slice(to);
			} else if (frame.event === 'full') json = frame.data;
			if (mode !== 'problem') check();
			if (expected !== 'view') assert.equal((await next()).event, 'view');
		} };
	};
	const pages = [await open(cold, true)];
	for (const route of ['wifi', 'tailscale', 'local'] as const) {
		if (route !== cold) pages.push(await open(route, true));
		pages.push(await open(route, false));
	}
	let notifications = 0;
	gui.operate.changed(() => notifications++);
	const tick = async (mode: 'change' | 'private' | 'problem' | 'reset', mergeOnly = false) => {
		if (mergeOnly) changed();
		else assert.deepEqual(await gui.operate.snapshot({ box: true, has: () => true }, true), { bases: [] });
		// A view event fences this tick on every stream, including those that must receive no net.
		gui.setView(gui.view() === 'auto' ? 'geek' : 'auto');
		await Promise.all(pages.map(page => page.update(mode)));
	};
	detail++;
	await tick('private');
	assert.equal(notifications, 0, 'a change to private fields alone does not notify an operator');
	revision++; detail++;
	await tick('change');
	assert.equal(notifications, 1);
	box = true;
	await tick('change', true);
	for (const page of pages) page.close();
	pages.length = 0;
	revision++; detail++;
	await tick('change'); // reconnect while the server may still be handling the old connections' close events
	for (const route of ['tailscale', 'wifi', 'local'] as const) pages.push(await open(route, true));
	broken = true;
	await tick('problem');
	broken = false;
	await tick('reset');
	revision++;
	await tick('change');
});

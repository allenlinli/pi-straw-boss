import assert from "node:assert/strict";
import { test } from "node:test";
import { decodePlaintext, encodePlaintext } from "../src/link/kinds.ts";
import { dec, enc, int, list, readList } from "../src/link/canon.ts";
import { DEVICE_FRESH_MS } from "../src/capacity.ts";
import { createMainActivity } from "../src/server/mainactivity.ts";
import { mainsOf, type MainFact } from "../src/server/unitstop.ts";
import { UnitReporter } from "../src/link/unitstatus.ts";
import { readLinkKey } from "../src/server/linkwatch.ts";

const MIN = 60_000, active = 28_000_000 * MIN, now = active + 7 * MIN + 19_000;
const handle = "0123456789abcdef", device = "a".repeat(26);
const main = { handle, unit: "build", name: "api", state: "working", by: device, stopping: false };
const units = [{ unit: "build", state: "running", monitors: [], report: "" }];

test("a minute of activity round trips with or without a kind; legacy entries still have no activity key", () => {
	for (const extra of [{ active }, { kind: "standing", active }, {}, { kind: "coordinator" }]) {
		const status = { units, mains: [{ ...main, ...extra }] };
		assert.deepEqual(decodePlaintext("unit-status", encodePlaintext("unit-status", status)), status);
	}
});

test("activity comes from the capacity sample, and the status keeps its controller and team scope", async () => {
	let clock = now;
	const activity = createMainActivity(() => clock);
	activity.sample([{ session: "mine", worked: active + 59_999, fileMtime: now }, { session: "other", fileMtime: active - 1 }, { session: "unknown", movedUnknown: true, fileMtime: now }]);
	const fact = (session: string, team: string, by: string): MainFact => ({ name: session, state: "working", row: { workspace: "w", label: "build", main: session, name: session, device: by, deviceLabel: by, team, level: "dispatch" } });
	const read = (device: string, share = "status") => mainsOf({ team: "team", device }, { box: "box", share, admin: (_, d) => d === "admin", active: activity.get, facts: async () => [fact("mine", "team", "myself"), fact("other", "team", "them"), fact("unknown", "team", "them"), fact("mine", "elsewhere", "myself")] });
	assert.deepEqual((await read("myself")).map((m) => [m.name, m.active]), [["mine", active]]);
	assert.deepEqual((await read("admin")).map((m) => [m.name, m.active]), [["mine", active], ["other", active - MIN], ["unknown", undefined]]);
	assert.deepEqual(await read("myself", "presence"), []);
	clock += DEVICE_FRESH_MS + 1;
	assert.ok(!("active" in (await read("myself"))[0]!));
	activity.sample([]);
	assert.equal(activity.get("mine"), undefined);
});

test("a changed activity minute resends only to the controller that can see it, until the ordinary heartbeat", async () => {
	let stamp = active, clock = active + MIN - 1;
	const sent: string[] = [], caps = (team: string, device: string) => device === "new" && team === "t" ? ["unit-status.mains", "unit-status.active"] : ["unit-status.mains"];
	const reporter = new UnitReporter({
		controllers: () => ["old", "new"].map((device) => ({ team: "t", device })), caps,
		units: async () => units, mains: async () => [{ ...main, active: stamp }], report: () => "",
		status: async (_team, device) => void sent.push(device), notice: async () => {}, now: () => clock, log: () => {},
	});
	await reporter.tick();
	assert.deepEqual(sent.splice(0), ["old", "new"]);
	clock += 1; stamp += MIN;
	await reporter.tick();
	assert.deepEqual(sent.splice(0), ["new"], "no byte-identical resend to the older controller");
	clock += MIN - 1;
	await reporter.tick();
	assert.deepEqual(sent, ["old"], "its one-minute heartbeat is still due");
});

test("the wire never carries sub-minute precision and rejects a malformed activity field", () => {
	const encoded = encodePlaintext("unit-status", { units, mains: [{ ...main, active: active + 35_123 }] });
	const [u, entries] = dec(encoded), fields = dec(readList(entries!)[0]!);
	assert.equal(fields.length, 8);
	assert.equal(fields[6]!.length, 0);
	assert.deepEqual(fields[7], int(active));
	assert.equal(decodePlaintext("unit-status", enc(u!, list([enc(...fields.slice(0, 7), int(active + 1))]))), null);
});

test("watch views count minutes on the reader's clock without waking on the age or the timestamp", () => {
	const read = (when: number, stamp: number | undefined, key: { handle?: string; unit?: string }) => readLinkKey({ short: "aaaaaa", ...key }, { units: () => [{ team: "t", device, label: "box", at: now, units, mains: [{ ...main, ...(stamp === undefined ? {} : { active: stamp }) }] }], waits: () => [] }, when)!;
	for (const key of [{}, { unit: "build" }, { handle }]) {
		const first = read(now, active, key), row = (v: typeof first) => key.handle ? v.view : (v.view.mains as Record<string, unknown>[])[0]!;
		assert.equal(row(first).activeMinutesAgo, 7);
		assert.equal(row(read(now + MIN, active, key)).activeMinutesAgo, 8);
		assert.equal(row(read(now, active + 20 * MIN, key)).activeMinutesAgo, 0, "clock skew");
		assert.equal(read(now + MIN, active + MIN, key).facts, first.facts);
		assert.ok(!("activeMinutesAgo" in row(read(now, undefined, key))));
	}
});

import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { appBase, carWorld, COORD, INTEG } from "./train-car-rig.ts";
import { CODE, evidence, SHA_A, SHA_B, slip } from "./train-fixtures.ts";

test("receipt awaits the server's async git once per distinct delta head", async () => {
	const w = carWorld({ checkEvidence: true });
	try {
		appBase(w);
		const original = w.deps.git, calls: string[][] = [];
		w.deps.git = async (cwd, args, env) => {
			if (!args.includes("merge-base")) return original(cwd, args, env);
			await new Promise<void>(done => setImmediate(done));
			calls.push(args); return "";
		};
		const proof = evidence({}, { evidence: "proof.txt", delta: "proof.txt", on: { head: SHA_B } });
		const entries = proof.accepted as unknown[];
		writeFileSync(join(w.work, "proof.txt"), "passed");
		writeFileSync(join(w.work, "accept.json"), JSON.stringify({ ...proof, accepted: [...entries, ...entries] }));
		w.book.noteForward({ fwd: "e".repeat(16), from: COORD, to: [INTEG], text: slip({ accept: "accept.json" }) });
		const got = await w.integ.set({ state: "received", car: { head: SHA_A, project: "acme" }, fields: { train: CODE, departs: "next" } });
		assert.equal(got.state, "received");
		assert.deepEqual(calls.map(args => args.slice(-2)), [[SHA_B, SHA_A]]);
	} finally { w.done(); }
});

test("receipt checks the selected slip even when another block shares its head or the restart copy is too short", async () => {
	for (const mode of ["duplicate", "long"]) {
		const w = carWorld({ checkEvidence: true });
		try {
			appBase(w);
			const bad = slip({ accept: "bad.json", light: mode === "long" ? "x".repeat(9000) : "passed" });
			w.book.noteForward({ fwd: "e".repeat(16), from: COORD, to: [INTEG], text: mode === "long" ? bad : `${bad}\n\n${slip({ tickets: "T-16", accept: "none" })}` });
			writeFileSync(join(w.work, "bad.json"), "[]");
			await assert.rejects(w.integ.set({ state: "received", car: { head: SHA_A, project: "acme" }, fields: { train: CODE, departs: "next" } }), { message: "sb: evidence file must be a JSON object" });
		} finally { w.done(); }
	}
});

test("receipt checks the forwarded evidence before recording a car or queuing its notice", async () => {
	const w = carWorld({ checkEvidence: true });
	try {
		appBase(w);
		const accept = "accept.json", text = slip({ accept });
		w.book.noteForward({ fwd: "e".repeat(16), from: COORD, to: [INTEG], text });
		const receive = () => w.integ.set({ state: "received", car: { head: SHA_A, project: "acme" }, fields: { train: CODE, departs: "next" } });
		await assert.rejects(receive(), { message: "sb: car T-15: cannot read the evidence file accept.json" });
		writeFileSync(join(w.work, "proof.txt"), "passed");
		for (const [bad, message] of [
			[[], "sb: evidence file must be a JSON object"],
			[evidence({}, { evidence: "proof.txt", on: { head: SHA_B } }), "sb: evidence entry 1: on.head is not the car's head"],
			[evidence({}, { evidence: "proof.txt", nod: " " }), "sb: evidence entry 1: nod is empty"],
		] as const) {
			writeFileSync(join(w.work, accept), JSON.stringify(bad));
			await assert.rejects(receive(), { message });
			assert.equal(w.book.read("acme").length, 0);
			assert.equal(w.book.pending().length, 0);
		}
		writeFileSync(join(w.work, accept), JSON.stringify(evidence({}, { evidence: "proof.txt" })));
		assert.equal((await receive()).state, "received");
	} finally { w.done(); }
});

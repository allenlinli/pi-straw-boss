import assert from "node:assert/strict";
import { chmodSync, lstatSync, mkdirSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { boundTrainProof, canonicalProofCheckout, parseTrainProofPolicy, proofSlipDigest, readTrainProofPolicy, requireServerTrainProof } from "../src/server/trainproof.ts";
import { carWorld } from "./train-car-rig.ts";

const directory = "/run/straw-boss";
const row = { project: "acme", checkout: "/srv/work/acme", app: "web", base: "develop", url: "ssh://git@forge.example.test:2222/team/acme.git", knownHosts: "acme.hosts", identity: "acme.pub" };
const ed25519 = (fill: number) => {
	const blob = Buffer.alloc(51, fill);
	blob.writeUInt32BE(11, 0);
	blob.write("ssh-ed25519", 4);
	blob.writeUInt32BE(32, 15);
	return `ssh-ed25519 ${blob.toString("base64")}\n`;
};
const hostKey = `[forge.example.test]:2222 ${ed25519(1)}`;
const identity = ed25519(2);
const readPin = (path: string): string => path.endsWith(".hosts") ? hostKey : identity;
const policy = (rows: unknown[] = [row], read = readPin, canonical = (_: string) => true) => parseTrainProofPolicy(JSON.stringify({ v: 1, projects: rows }), directory, read, canonical);

test("an administrator binding resolves precisely its two protected public inputs", () => {
	const files: string[] = [];
	const config = policy([row], (path) => { files.push(path); return readPin(path); });
	assert.deepEqual(files, [join(directory, "acme.hosts"), join(directory, "acme.pub")]);
	assert.deepEqual(config, { kind: "ready", entries: [{ ...row, knownHosts: files[0], identity: files[1] }] });
});

for (const [purpose, changes, reason] of [
	["an SSH alias", { url: "forge:team/acme.git" }, /explicit ssh/],
	["a credential-bearing URL", { url: "ssh://git:x@forge.example.test:2222/team/acme.git" }, /explicit ssh/],
	["an out-of-range port", { url: "ssh://git@forge.example.test:65536/team/acme.git" }, /explicit ssh/],
	["a loopback endpoint at policy load", { url: "ssh://git@127.0.0.1:2222/team/acme.git" }, /nonlocal host/],
	["an unnormalized checkout", { checkout: "/srv/work/../acme" }, /canonical checkout/],
	["a pin outside the policy directory", { knownHosts: "../other.hosts" }, /local filenames/],
	["an identity not explicitly public", { identity: "client" }, /\.pub client key/],
	["another SSH port's pin", { url: "ssh://git@forge.example.test:22/team/acme.git" }, /configured host and port/],
] as const) test(`the proof policy refuses ${purpose}`, () => {
	const result = policy([{ ...row, ...changes }]);
	assert.equal(result.kind, "invalid");
	if (result.kind === "invalid") assert.match(result.reason, reason);
});

test("a forwarded block digest distinguishes malformed UTF-16 from literal replacement characters", () => {
	assert.notEqual(proofSlipDigest("auth: \uD800"), proofSlipDigest("auth: \uFFFD"));
});

test("ambiguous bindings and more than one host key are invalid rather than ignored", () => {
	for (const rows of [[row, { ...row, checkout: "/srv/other" }], [row, { ...row, project: "other" }]]) assert.equal(policy(rows).kind, "invalid");
	const multiple = policy([row], (file) => file.endsWith(".hosts") ? hostKey.repeat(2) : identity);
	assert.equal(multiple.kind, "invalid");
	assert.equal(policy([row], (file) => file.endsWith(".hosts") ? hostKey : "ssh-ed25519 AAAAB3NzaC1lZDI1NTE5AAAAIA==\n").kind, "invalid", "an algorithm label and valid Base64 do not make a complete public key");
	assert.equal(policy([row], (file) => file.endsWith(".hosts") ? hostKey : `${identity.trimEnd()}=\n`).kind, "invalid", "excess Base64 padding is not a valid pin");
	assert.throws(() => boundTrainProof(multiple, row.project, row.checkout), /invalid administrator train proof policy/);
});

test("the pinned checkout cannot be passed under another project even through a different spelling", (t) => {
	const w = carWorld();
	t.after(w.done);
	const alias = join(w.root, "alias");
	mkdirSync(w.checkout);
	symlinkSync(w.checkout, alias);
	assert.equal(policy([{ ...row, checkout: alias }], readPin, canonicalProofCheckout).kind, "invalid", "administrator path itself must not be an alias");
	const config = policy([{ ...row, checkout: w.checkout }], readPin, canonicalProofCheckout);
	assert.throws(() => boundTrainProof(config, "other", alias), /project\/checkout/);
	assert.equal(boundTrainProof(config, row.project, alias)?.checkout, w.checkout);
	assert.equal(boundTrainProof(config, "other", w.work), undefined);
	renameSync(w.checkout, join(w.root, "moved"));
	symlinkSync(w.work, w.checkout);
	assert.throws(() => boundTrainProof(config, "other", w.checkout), /project\/checkout/, "a replaced canonical path must not become legacy");
});

test("the resident opener must hand off a pinned train; policy off and unrelated projects do not need a server", async (t) => {
	const w = carWorld();
	t.after(w.done);
	mkdirSync(w.checkout);
	const config = policy([{ ...row, checkout: w.checkout }], readPin, canonicalProofCheckout);
	const id = { project: row.project, code: "2026-11-07-a" }, request = { id, checkout: w.checkout, sender: "integrator", request: "manifest" };
	await assert.rejects(requireServerTrainProof(request, config), /must be opened by a tower run of the sb server/);
	await assert.rejects(requireServerTrainProof({ ...request, checkout: w.work }, config), /project\/checkout/);
	await requireServerTrainProof({ ...request, checkout: w.work, id: { ...id, project: "other" } }, config);
	await requireServerTrainProof(request, { kind: "off" });
});

test("the loader distinguishes absence from unsafe policy directories, files and pins", { skip: process.platform === "win32" }, (t) => {
	const w = carWorld();
	t.after(w.done);
	const dir = join(w.root, "policy"), path = join(dir, "train-proof.json"), hosts = join(dir, row.knownHosts), client = join(dir, row.identity);
	const uid = lstatSync(w.root).uid;
	const load = () => readTrainProofPolicy(path, w.root, uid);
	assert.equal(load().kind, "off", "missing policy is disabled");
	mkdirSync(w.checkout);
	mkdirSync(dir);
	writeFileSync(path, JSON.stringify({ v: 1, projects: [{ ...row, checkout: w.checkout }] }));
	writeFileSync(hosts, hostKey);
	assert.equal(load().kind, "invalid", "a missing required pin is not an absent policy");
	writeFileSync(client, identity);
	assert.equal(load().kind, "ready");
	assert.equal(readTrainProofPolicy(path, w.root, uid + 1).kind, "invalid", "wrong owner");
	chmodSync(dir, 0o775);
	assert.equal(load().kind, "invalid", "group-writable directory");
	chmodSync(dir, 0o755);
	chmodSync(hosts, 0o666);
	assert.equal(load().kind, "invalid", "group/other-writable pin");
	chmodSync(hosts, 0o644);
	unlinkSync(client);
	symlinkSync(hosts, client);
	assert.equal(load().kind, "invalid", "a linked pin is rejected before reading its target");
	unlinkSync(client);
	mkdirSync(client);
	assert.equal(load().kind, "invalid", "only regular pin files are read");
	writeFileSync(path, " ".repeat(64 * 1024 + 1));
	assert.equal(load().kind, "invalid", "oversized policy");
});

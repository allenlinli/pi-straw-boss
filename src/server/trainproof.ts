import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, type Stats } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseSlip, slipBlocks, ticketBound } from "../train/accept.ts";
import { isName, isObject, SHA_RE } from "../train/spec.ts";
import type { TrainOpenFacts } from "../opener.ts";
import { appFromRequest, type TrainId } from "../trainrole.ts";
import { safeUrl } from "./carremote.ts";

// Unlike a checkout's origin, the optional proof binding and the two SSH inputs used for it live outside the train user's authority.
export const TRAIN_PROOF_POLICY = "/run/straw-boss/train-proof.json";
const MAX_POLICY = 64 * 1024, MAX_PIN = 16 * 1024, MAX_BINDINGS = 32;
const BRANCH = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
const SSH_URL = /^ssh:\/\/[A-Za-z0-9][A-Za-z0-9._-]*@([A-Za-z0-9][A-Za-z0-9.-]*)(?::([1-9][0-9]{0,4}))?\/[A-Za-z0-9_][A-Za-z0-9._-]*(?:\/[A-Za-z0-9_][A-Za-z0-9._-]*)+$/;
const KEY = /^(ssh-(?:ed25519|rsa)|ecdsa-sha2-nistp(?:256|384|521)) ([A-Za-z0-9+/]+={0,2})$/;
const CURVE_POINT = { nistp256: 65, nistp384: 97, nistp521: 133 } as const;
const proofUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Invalid bytes must never become a replacement character in a proof input. */
export function decodeProofUtf8(bytes: Uint8Array): string {
	try { return proofUtf8.decode(bytes); } catch { throw new Error("sb: train proof input is not valid UTF-8"); }
}
const proofRealpath = (path: string): string => {
	if (/[\uD800-\uDFFF]/u.test(path)) throw new Error("sb: train proof path is not valid Unicode");
	return decodeProofUtf8(realpathSync.native(path, { encoding: "buffer" }));
};

function publicKey(line: string): boolean {
	const m = KEY.exec(line);
	if (!m) return false;
	const kind = m[1]!, encoded = m[2]!;
	const blob = Buffer.from(encoded, "base64");
	const canonical = blob.toString("base64");
	if (encoded !== canonical && encoded !== canonical.replace(/=+$/, "")) return false;
	let pos = 0;
	const field = () => {
		if (pos + 4 > blob.length) return undefined;
		const size = blob.readUInt32BE(pos), first = pos + 4, end = first + size;
		if (end > blob.length) return undefined;
		pos = end;
		return blob.subarray(first, end);
	};
	if (field()?.toString("utf8") !== kind) return false;
	if (kind === "ssh-ed25519") return field()?.length === 32 && pos === blob.length;
	if (kind === "ssh-rsa") {
		const positive = (part: Buffer | undefined) => part && part.length > 0 && part[0]! < 128 && (part[0] !== 0 || (part.length > 1 && part[1]! >= 128));
		return Boolean(positive(field()) && positive(field()) && pos === blob.length);
	}
	const curve = kind.slice("ecdsa-sha2-".length) as keyof typeof CURVE_POINT;
	if (field()?.toString("utf8") !== curve) return false;
	const point = field();
	return point?.length === CURVE_POINT[curve] && point[0] === 4 && pos === blob.length;
}

export interface ProofBinding {
	readonly project: string;
	readonly checkout: string;
	readonly app: string;
	readonly base: string;
	readonly url: string;
	readonly knownHosts: string;
	readonly identity: string;
}
export type ProofPolicy = { kind: "off" } | { kind: "invalid"; reason: string } | { kind: "ready"; entries: readonly ProofBinding[] };
const codeOf = (e: unknown) => (e as NodeJS.ErrnoException).code;
const trustedOwner = (st: Stats, uid: number) => st.uid === uid && !(st.mode & 0o022);

/** `false` is an absent directory, never a link or an unreadable directory. Check every parent before looking at its children. */
function trustedDirectory(dir: string, root: string, uid: number): boolean {
	if (!isAbsolute(dir) || resolve(dir) !== dir || (dir !== root && !dir.startsWith(root === "/" ? root : `${root}/`))) throw new Error("policy is outside its trust root");
	let path = root;
	for (const part of ["", ...dir.slice(root.length).split("/").filter(Boolean)]) {
		path = join(path, part);
		try {
			const st = lstatSync(path);
			if (!st.isDirectory() || !trustedOwner(st, uid)) throw new Error("policy path must contain only root-owned directories not writable by group or others");
		} catch (error) { if (codeOf(error) === "ENOENT") return false; throw error; }
	}
	return true;
}

function trustedText(path: string, max: number, uid: number): string {
	const before = lstatSync(path);
	if (!before.isFile() || !trustedOwner(before, uid) || before.size > max) throw new Error("policy and SSH pins must be bounded root-owned regular files not writable by group or others");
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const st = fstatSync(fd);
		if (!st.isFile() || !trustedOwner(st, uid) || st.ino !== before.ino || st.dev !== before.dev || st.size > max) throw new Error("policy or SSH pin changed while being opened");
		const bytes = Buffer.alloc(max + 1);
		let n = 0, read: number;
		while (n < bytes.length && (read = readSync(fd, bytes, n, bytes.length - n, null)) > 0) n += read;
		if (n > max) throw new Error("policy or SSH pin is too large");
		return decodeProofUtf8(bytes.subarray(0, n));
	} finally { closeSync(fd); }
}

/** The loader supplies `readPin` only after checking the policy's parent directories. It never treats a stored string as a command or credential. */
export function parseTrainProofPolicy(text: string, dir: string, readPin: (path: string) => string, isCanonicalCheckout: (path: string) => boolean): ProofPolicy {
	try {
		let raw: unknown;
		try { raw = JSON.parse(text); } catch { throw new Error("policy is not valid JSON"); }
		if (!isObject(raw) || raw.v !== 1 || Object.keys(raw).length !== 2 || !Array.isArray(raw.projects) || raw.projects.length < 1 || raw.projects.length > MAX_BINDINGS) throw new Error("policy requires v: 1 and 1–32 project bindings");
		const entries: ProofBinding[] = [], projects = new Set<string>(), checkouts = new Set<string>();
		for (const row of raw.projects as unknown[]) {
			if (!isObject(row) || Object.keys(row).length !== 7) throw new Error("policy binding must name project, checkout, app, base, url, knownHosts and identity");
			const { project, checkout, app, base, url, knownHosts, identity } = row;
			if (!isName(project) || !isName(app) || typeof checkout !== "string" || !isAbsolute(checkout) || resolve(checkout) !== checkout || checkout === "/" || checkout.length > 4096 || /[\u0000-\u001f\u007f]/.test(checkout)) throw new Error("invalid project, app or canonical checkout in proof policy");
			if (!isCanonicalCheckout(checkout)) throw new Error("proof policy checkout must name an existing canonical directory");
			if (typeof base !== "string" || !BRANCH.test(base) || base.includes("..")) throw new Error("invalid integration branch in proof policy");
			const target = typeof url === "string" && url.length <= 500 ? SSH_URL.exec(url) : null;
			if (!target || Number(target[2] ?? 22) > 65535 || typeof url !== "string" || safeUrl(url) !== url) throw new Error("proof requires an explicit ssh:// user, nonlocal host and repository path");
			if (!isName(knownHosts) || !isName(identity) || !identity.endsWith(".pub") || knownHosts === identity) throw new Error("proof pins must be distinct local filenames, with a .pub client key");
			if (projects.has(project) || checkouts.has(checkout)) throw new Error("a project or checkout may only be bound once");
			const files = { knownHosts: join(dir, knownHosts), identity: join(dir, identity) }, host = target[1]!.toLowerCase();
			const hostWord = target[2] && target[2] !== "22" ? `[${host}]:${target[2]}` : host;
			const hostLine = readPin(files.knownHosts).trim(), prefix = `${hostWord} `;
			if (!hostLine.startsWith(prefix) || !publicKey(hostLine.slice(prefix.length))) throw new Error("known-hosts pin must name only the configured host and port, with one public key");
			if (!publicKey(readPin(files.identity).trim())) throw new Error("client pin must contain one public key without a comment");
			projects.add(project);
			checkouts.add(checkout);
			entries.push({ project, checkout, app, base, url, ...files });
		}
		return { kind: "ready", entries };
	} catch (error) {
		const code = codeOf(error);
		return { kind: "invalid", reason: code ? `could not read an SSH pin (${code})` : (error as Error).message };
	}
}

export function loadTrainProofPolicy(): ProofPolicy {
	return process.platform === "linux" ? readTrainProofPolicy(TRAIN_PROOF_POLICY, "/", 0) : { kind: "off" };
}

/** Production fixes the trust root and UID above. Tests exercise the same filesystem checks in an isolated directory. */
export function readTrainProofPolicy(path: string, root: string, uid: number): ProofPolicy {
	const dir = dirname(path);
	try {
		if (!trustedDirectory(dir, root, uid)) return { kind: "off" };
		let text: string;
		try { text = trustedText(path, MAX_POLICY, uid); } catch (error) { if (codeOf(error) === "ENOENT") return { kind: "off" }; throw error; }
		return parseTrainProofPolicy(text, dir, (pin) => trustedText(pin, MAX_PIN, uid), canonicalProofCheckout);
	} catch (error) {
		const code = codeOf(error);
		return { kind: "invalid", reason: code ? `could not read proof policy (${code})` : (error as Error).message };
	}
}

/** The resident Pi tower has no server car book, so it cannot approve any policy-governed open. */
export async function requireServerTrainProof({ id, checkout }: TrainOpenFacts, policy = loadTrainProofPolicy()): Promise<void> {
	if (boundTrainProof(policy, id.project, checkout)) throw new Error("Administrator-pinned trains must be opened by a tower run of the sb server so its car book can verify the manifest");
}

export function canonicalProofCheckout(path: string): boolean {
	try { return lstatSync(path).isDirectory() && proofRealpath(path) === path; } catch { return false; }
}

type GitRead = (dir: string, args: string[]) => Promise<string>;

/** Prove membership instead of inferring it from the absence of a separately readable app repo. */
export async function requirePinnedApp(git: GitRead, checkout: string, dir: unknown): Promise<void> {
	const unknownMembership = () => new Error("sb: train proof cannot establish that the app belongs to the pinned checkout");
	if (typeof dir !== "string" || !dir.trim() || isAbsolute(dir)) throw unknownMembership();
	// Check the declared components before normalization can discard one of them.
	if (dir.split(sep === "\\" ? /[/\\]/ : "/").includes("..")) throw unknownMembership();
	const folder = resolve(checkout, dir), inside = relative(checkout, folder);
	if (inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) throw unknownMembership();
	const ancestors: string[] = [];
	for (let path = folder; path !== checkout; path = dirname(path)) ancestors.push(relative(checkout, path).split(sep).join("/"));
	if (ancestors.length && await pinnedGitlink(git, checkout, ancestors)) throw new Error("sb: a pinned train proof does not support a submodule app");
	try {
		if (!lstatSync(folder).isDirectory() || proofRealpath(folder) !== folder) throw unknownMembership();
		const checkoutGit = await repositoryIdentity(git, checkout);
		const appGit = folder === checkout ? checkoutGit : await repositoryIdentity(git, folder);
		if (checkoutGit.top !== checkout || appGit.top !== checkout || appGit.dir !== checkoutGit.dir) throw unknownMembership();
	} catch { throw unknownMembership(); }
}

async function repositoryIdentity(git: GitRead, folder: string): Promise<{ dir: string; top: string }> {
	const parts = (await git(folder, ["rev-parse", "--absolute-git-dir", "--show-toplevel", "--is-inside-work-tree"])).split("\n");
	const [dir, top, worktree, end] = parts;
	if (parts.length !== 4 || end !== "" || worktree !== "true" || !dir || !top || !isAbsolute(dir) || !isAbsolute(top)) throw new Error("ambiguous Git repository identity");
	return { dir: proofRealpath(dir), top: proofRealpath(top) };
}

async function pinnedGitlink(git: GitRead, checkout: string, paths: string[]): Promise<boolean> {
	const modules = join(checkout, ".gitmodules"), pathsSet = new Set(paths);
	try {
		let exists = true;
		try { if (!lstatSync(modules).isFile()) throw new Error("expected a regular .gitmodules file"); } catch (error) { if (codeOf(error) !== "ENOENT") throw error; exists = false; }
		if (exists) {
			let config: string;
			try { config = await git(checkout, ["config", "--no-includes", "--file", modules, "--null", "--get-regexp", "^submodule\\..*\\.path$"]); }
			catch (error) { if ((error as { code?: unknown }).code !== 1) throw error; config = ""; }
			if (config.split("\0").some((row) => pathsSet.has(row.slice(row.indexOf("\n") + 1).replace(/\/+$/, "")))) return true;
		}
		const entries = await git(checkout, ["--literal-pathspecs", "ls-files", "-s", "-z", "--", ...paths]);
		return entries.split("\0").some((line) => line.startsWith("160000 ") && pathsSet.has(line.slice(line.indexOf("\t") + 1)));
	} catch { throw new Error("sb: train proof could not determine whether the app is a submodule"); }
}

/** Compare complete forwarded blocks, ignoring only line endings and edge whitespace as the manifest builder does. */
export function proofSlipDigest(block: string): string {
	// Hash code units directly so an unpaired surrogate cannot collapse to a replacement character.
	return createHash("sha256").update(block.split(/\r?\n/).map((line) => line.trimEnd()).join("\n").trim(), "utf16le").digest("hex");
}

/** Use the same slip parser as car receipt, without silently dropping a malformed block or truncating the complete header values. */
export function pinnedTrainManifest(text: string, id: TrainId, proof: ProofBinding) {
	if (Buffer.byteLength(text) > 256 * 1024) throw new Error("sb: pinned train manifest is too large");
	const { header, blocks } = slipBlocks(text);
	const lines = (value: string) => value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).join("\n");
	if (lines([header, ...blocks].join("\n")) !== lines(text)) throw new Error("sb: pinned train manifest has text outside its header or car slip blocks");
	const field = (key: string) => {
		const lines = header.split(/\r?\n/).map((line) => line.trim()).filter((line) => new RegExp(`^${key}\\s*:`, "i").test(line));
		if (lines.length !== 1) throw new Error(`sb: pinned train manifest needs exactly one ${key} field`);
		return lines[0]!.slice(lines[0]!.indexOf(":") + 1).trim();
	};
	if (field("project") !== id.project || field("code") !== id.code || field("app") !== proof.app || appFromRequest(header) !== proof.app || field("base") !== proof.base) throw new Error("sb: train proof policy project, app or integration base does not match the whole manifest header");
	if (!blocks.length || blocks.length > 64) throw new Error("sb: pinned train manifest needs 1–64 car slip blocks");
	const cars = blocks.map((block) => {
		const { fields, tickets, problems } = parseSlip(block), { car, branch, head, coordinator } = fields;
		if (problems.length || !tickets.length || ticketBound(tickets).length || car !== proof.app || !branch || !head || !SHA_RE.test(head) || !coordinator) throw new Error("sb: pinned train manifest has an invalid car slip or a different app");
		return { head, digest: proofSlipDigest(block) };
	});
	if (new Set(cars.map((car) => car.head)).size !== cars.length) throw new Error("sb: pinned train manifest repeats a car head");
	return cars;
}

/** Find a binding by either half of the pair: the absence of one half can never select the legacy proof for the other. */
export function boundTrainProof(policy: ProofPolicy | undefined, project: string | undefined, workspaceCheckout: string | undefined): ProofBinding | undefined {
	if (!policy || policy.kind === "off") return undefined;
	if (policy.kind === "invalid") throw new Error(`sb: invalid administrator train proof policy: ${policy.reason}`);
	if (!project || !workspaceCheckout || !isAbsolute(workspaceCheckout)) throw new Error("sb: train proof needs the server-observed workspace checkout and project");
	let checkout: string;
	try { checkout = proofRealpath(workspaceCheckout); } catch { throw new Error("sb: train proof could not resolve the server-observed workspace checkout"); }
	const candidates = policy.entries.filter((row) => row.project === project || row.checkout === checkout || row.checkout === resolve(workspaceCheckout));
	const binding = candidates[0];
	if (binding && (candidates.length > 1 || binding.project !== project || binding.checkout !== checkout)) throw new Error("sb: train proof policy project/checkout binding does not match this workspace");
	return binding;
}

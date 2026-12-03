import { iso } from "./phrase.ts";
import { randomBytes } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { isAbsolute, join, parse } from "node:path";
import { type BoardEnd, boardPath, carsDir, endOf as boardEnd, readBoard, readEnd, trainboardDir } from "../train/board.ts";
import { appLinkPaths, appRepos, gitmodulesPaths, readApps } from "../train/appsconfig.ts";
import { addState, type CarFile, carFileName, type CarState, type CarView, coordinatorWord, emptyCar, endOf, landedWord, type NoticeRecord, type RestartSection, type Setter, type SlipFacts, slipsInText, type StateEntry, stateLine, type StateNotice, validateStateFields } from "../train/cars.ts";
import { isCode, isName, isObject, SHA_RE } from "../train/spec.ts";
import { writePrivate } from "../trainboard.ts";
import { FORWARD_KEEP_MS, type Life, liveForward, liveLife, MAX_FORWARDS, MAX_RESTART_READ, RESTART_KEEP_MS, restartEntries, restoredOf, savedOf, TRAIN_KEEP_MS, type Unconfirmed } from "./carkeep.ts";
import type { BookStore, Loaded, SavedForward } from "./carstore.ts";

// The server's book of cars (docs/specs/2026-11-07-train-workers.md §5.5, §24; todo #125 task 5a). Every car state is set here, and every check that rests on a state or a notice asks here. The train's shell runs as the same user as pi and this server: it can
// open the control socket, name any session, pid and pane, and write any file under the state folder. Node gives the server no peer credentials of a socket. So no secret and no file proves who a caller is, and nothing the guard or the integrator relies on
// rests on a caller's word. The book holds three kinds of thing:
//   - Facts the server establishes itself. A car's identity (app, tickets, branch, head, coordinator) is read from the slip the tower forwarded, which the tower's code stamped (the forward record, in memory). `landed` is a commit that git finds on the real
//     remote branch of the base: its tip read by `ls-remote` with no repository, then fetched into a repository this server makes for that check alone (inspected, then removed) from a URL the server read at the open. The cars a train may touch are the heads of the manifest the server was handed at the open. A notice is told when the broker answered.
//     A car lands once (#15): `received` is refused for a head the same git check finds on the base's remote branch already, which holds after a restart because it rests on nothing the book remembers.
//   - A car's lives (#14). A car ends `returned`, `dropped` or `landed`. A forward of the same head that the tower made after that end is its coordinator sending the slip again, so the integrator's next state starts a new life of the car: a new car file under
//     the same name, with notices of its own. The life before stays in the book under `<name>#<n>` (its notice is still sent, and the train that dropped it still reads it); the journal shows the current life.
//   - Claims, each limited to the claimer's own train and granting nothing: `dropped` and `returned` of a car on the claimer's train (it only ends that car's ride), the same of a car the integrator received once the server holds that car's train as gone
//     (`endsReceived`), the `version` text of `landed`, and the integrator's `train`, `departs` and `reason` text. A
//     process that claims a role it is not can, at worst, end the rides of the cars of the train it registered as (it must be that train's session by Herdr's pane record and the server's own open), end a car the integrator it registered as
//     received once that car's train is gone, or put those words in the notice of a car the tower forwarded to the integrator it registered as.
//   - A per-session secret that `register` hands the pi process, once. It is defense in depth, not proof: a registration is not replaced while its process lives, the start time of the process is required, and nothing above depends on it.
// The car files and notice records under the trainboard are a display journal for the yard (they are written here, never read here): a train can write there. The book's own saved copy (todo #189, carstore.ts) is another file, in the server's
// own folder, and a restart keeps only a private resend list of it, never restored trust: a process of the same user can write it and read its key, so a start takes nothing from it as a fact and sends nothing (carkeep.ts). Its cars come back as
// history, `unconfirmed (restart)`, on which nothing rests, and its forwards as slips held, never as forwards. A session a held car or slip names (its coordinator, the forward's sender, or its integrator) reads it in the `restart` section of
// `cars-read` (`restartFor`); nobody else does. The coordinator's resend and the tower's forward set everything again. Train opens do not come back from it: a train is this book's again when its integrator asks the tower to open it again on the same manifest, and the opener takes the live train back (train/takeback.ts). So a forward made before the start
// is gone, and the integrator's refusal says so (todo #154): for as long as such a forward would have been kept, it names the server's start and the way back, which is the fact again (the coordinator sends the slip, the tower forwards it).

const KEEP_MS = FORWARD_KEEP_MS, MAX_FILES = 256;
const BASE_RE = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
/**
 * What the server fetches from: an `https://host/...` or `ssh://host/...` URL, or an scp-like `user@host:path` (no slash before the colon, so git reads it as ssh and never as a path). Anything git could read on this computer (an absolute or relative path, `~`,
 * `file://`, `x:y`), any other transport (`http`, `git`, `ext::`, `fd::`), an option, a host that begins with a dash, a user or scp path that begins with a dash, and white space are no remote: a train that reaches the checkout's configuration can point it at a
 * repository on this computer that it controls (RR-F002). So is a host that is this computer (RR2-F002): `localhost`, `*.localhost`, a loopback or `0.` address in any spelling, `0.0.0.0`, this machine's own host name and its `.local` name; an ssh to
 * those reaches a repository the train can write.
 */
const HOST = "(?<host>[A-Za-z0-9][A-Za-z0-9.-]*)", USER = "(?:[^\\s/@:-][^\\s/@:]*@)?";
const URL_OK = [new RegExp(`^https://${USER}${HOST}(?::\\d{1,5})?(?:/[^\\s]*)?$`, "i"), new RegExp(`^ssh://${USER}${HOST}(?::\\d{1,5})?(?:/[^\\s]*)?$`, "i"), new RegExp(`^[A-Za-z0-9][A-Za-z0-9._-]*@${HOST}:[^\\s-][^\\s]*$`)];
/** True for a host that is this computer, or spelled so that a resolver could read it as such (a number that is not a plain dotted quad, a quad that starts with 127 or 0). */
function localHost(host: string): boolean {
	const h = host.toLowerCase().replace(/\.+$/, "");
	if (h === "localhost" || h.endsWith(".localhost") || h === "localhost.localdomain") return true;
	const labels = h.split(".");
	if (labels.every((l) => /^(?:0x[0-9a-f]+|[0-9]+)$/.test(l))) {
		const quad = labels.length === 4 && labels.every((l) => /^(?:0|[1-9][0-9]{0,2})$/.test(l) && Number(l) <= 255);
		return !quad || labels[0] === "127" || labels[0] === "0";
	}
	const mine = hostname().toLowerCase().replace(/\.+$/, ""), short = mine.split(".")[0]!;
	return [mine, short, `${short}.local`, `${mine}.local`].includes(h);
}
export const safeUrl = (url: string): string | undefined => {
	if (url.length > 500 || url.startsWith("-") || /\/\/[^/@]*@-/.test(url)) return undefined;
	for (const re of URL_OK) {
		const host = re.exec(url)?.groups?.host;
		if (host !== undefined) return localHost(host) ? undefined : url;
	}
	return undefined;
};
/** The host of a remote `safeUrl` accepts, and nothing else of it: no userinfo, port, or path (the unchecked notice names it, U1). */
export const hostOf = (url: string): string | undefined => {
	for (const re of URL_OK) { const host = re.exec(url)?.groups?.host; if (host !== undefined) return host.toLowerCase(); }
	return undefined;
};
export { openingFacts } from "../train/opening.ts";

export const refusal = (text: string) => new Error(text);

/** What the server knows of a session from the broker and Herdr: the pane token role, the train token, the pane and its folder, and the pids of the pane's foreground processes (pi is one). */
export interface Look { id: string; name: string; role?: string; train?: { project: string; code: string }; pane: string; workspace?: string; cwd?: string; foreground: number[] }
/** What Herdr's pane list says of one pane: its `sb_role` token and the train its `sb_train` token names. */
export interface PaneFacts { role?: string; train?: { project: string; code: string } }

export interface BookDeps {
	/** The state folder: the trainboard (the display journal) lives under it. */
	stateDir: string;
	/** The server's own folder: the mirror each `landed` check fetches into is made under it and removed after the check. */
	dir: string;
	/** The user's known_hosts as the server read it when it started: each check writes it for ssh to use (RR2-F002). Absent, ssh knows no host and an ssh remote cannot be checked. */
	knownHosts?: string;
	now(): number;
	/** When this server started, as the refusal of a forward it does not hold tells it (todo #154); the moment the book was made when absent. */
	startedAt?: number;
	look(session: string): Promise<Look | undefined>;
	/** The pane as Herdr lists it now; undefined when Herdr lists no such pane, and a rejection when the list cannot be read. */
	paneOf(pane: string): Promise<PaneFacts | undefined>;
	/** The checkout folder of the Herdr workspace a session runs in (where the open reads a project's remote); left out, or undefined, the session's own folder is used. */
	checkoutOf?(look: Look): Promise<string | undefined>;
	/** The start time of a process, in the form `register` is given; undefined when it cannot be told. */
	startOf(pid: number): string | undefined;
	/** Windows: when the start-time cache is cold, wait for the read already in flight before refusing a registered pi. */
	pendingStart?(pid: number): Promise<string | undefined>;
	/** git in a folder, with the folder's own configuration kept out of it (carops.ts `runGit`), and `env` added to the environment the server scrubbed; rejects when git exits non-zero. */
	git(cwd: string, args: string[], env?: Record<string, string>): Promise<string>;
	exists(path: string): boolean;
	log?(event: string, facts: Record<string, string | number | boolean>): void;
	/** 32 random bytes in hex (tests give a fixed one). */
	secret?(): string;
	/** Called when a state was added: the sender looks at once. */
	onChange?(): void;
	/** The saved copy of the book (carstore.ts): read when the book is made, written after each change. Left out, the book keeps everything in memory only. */
	store?: BookStore;
}

/**
 * A train the tower opened: what the server read from the manifest it was handed (the base and the heads of the cars) and from the tower's checkout (the remote), both before the train's process existed, and the open's own result.
 * `url` is absent for a train the server only learns of from a repeated open after a restart: the checkout may have been changed by the train since.
 */
export interface TrainRecord { project: string; code: string; session: string; pane: string; integrator: string; base?: string; heads: string[]; url?: string; /** The remote of each app that is a repository of its own (`appRemotesOf`), read with `url`; absent when `url` would be. */ appUrls?: Record<string, string | null>; /** The names the checkout's apps.json listed at that open (R0802D-F001). */ apps?: string[]; at: string }
/** A forward the tower's code stamped (runtools.ts): the event it came in, the session that sent it there, the sessions it went to, and the slips it carries as the server read them. */
export interface ForwardRecord { fwd: string; from: string; to: string[]; slips: SlipFacts[]; at: number }
interface Registration { session: string; pid: number; started: string; pane: string; at: number }

/** What a caller says of a car. For the integrator only the head (and the project) count: the rest is read from the forward, and a claim that differs from it is refused. */
export interface CarRef { project?: string; app?: string; head: string; tickets?: string[]; branch?: string; coordinator?: string }
export interface SetRequest { secret: unknown; state: CarState; car: CarRef; fields?: Record<string, unknown> }
/** `notice` is the line the coordinator is sent for the state: the integrator's wait for a `returned` notice hands it to the tower when this server's book is gone before it was delivered (#13). */
export interface SetResult { state: CarState; at: string; file: string; coordinator: string; notice?: string; /** Set on a `received` the server could not check against the base (the remote of the checkout was not read): why. */ unchecked?: string }
interface Held { file: CarFile; notice?: NoticeRecord }
/** What the start took back from the saved copy (todo #189): none (`memory`: the book has no store), no copy (`none`), a copy refused whole, or one it made a resend list of. */
type Kept = { kind: "memory" } | { kind: "none" } | { kind: "refused"; reason: string } | { kind: "restored" };
/** The check at `received` run before the queue (`precheck`): for which car, and why it was not checked when it could not be. */
interface Checked { head: string; app: string; unchecked?: string }

const text = (v: unknown, max: number): v is string => typeof v === "string" && v.trim() !== "" && v.length <= max;
const noticeName = (name: string) => name.replace(/\.json$/, ".notice.json");
/** What follows a car file's name in the key of an earlier life (`<name>#<n>`); no file name holds it. */
const PAST = "#";
const changedAt = (held: Held) => held.file.states.at(-1)?.at ?? "";
/** The `MAX_FILES` cars whose newest state is newest, in the book's order: the book's order after a restart is the journal's file names, so a plain slice of it would drop a car that just changed (MP-5664 was invisible to the integrator that received it). */
const newestFiles = (list: Held[]): Held[] => {
	if (list.length <= MAX_FILES) return list;
	const keep = new Set([...list].sort((a, b) => (changedAt(a) < changedAt(b) ? 1 : changedAt(a) > changedAt(b) ? -1 : 0)).slice(0, MAX_FILES));
	return list.filter((h) => keep.has(h));
};
/** git's first line of stderr, else the error's message (sb's own timeout names the command and its URL), with a URL's userinfo blanked (`blankUser`, also on the remotes a moved-remote refusal names): a token used as the https username goes into no tool text or log (R0772-F002, R0773-F001). */
const blankUser = (text: string) => text.replace(/\/\/[^/@\s'"]+@/g, "//***@");
const firstLine = (error: unknown) => blankUser(String((error as { stderr?: unknown }).stderr || (error as Error).message).trim().split("\n")[0]!).slice(0, 200);
/** Why git could not reach a remote, read from its first line of stderr; undefined for any other failure. Only `received` acts on it (0.77.2). */
export function reachClass(line: string): "auth" | "connection" | "repository-not-found" | undefined {
	if (/could not read (?:Username|Password)|terminal prompts disabled|Authentication failed|Access denied|Permission denied \(publickey|returned error: 40[13]|Host key verification failed/i.test(line)) return "auth";
	// A repository the remote says is not there, and no other "not found" (`ssh: command not found` is a broken server, not a gone repository; R0772-F003).
	if (/Repository not found|repository '[^']*' not found|does not appear to be a git repository|returned error: 404/i.test(line)) return "repository-not-found";
	if (/Could not resolve host|Connection refused|Connection timed out|timed out|Failed to connect|Network is unreachable|Could not read from remote repository|unable to access|Connection reset|Connection closed/i.test(line)) return "connection";
	return undefined;
}
/** The remote a check fetches from, in the refusals' words: the project's, or that of an app that is a repository of its own (a submodule of the project, 0.80.2). */
const remoteWord = (own: string | undefined) => (own === undefined ? "the project's remote" : `the remote of app ${own.slice(0, 64)}'s repository`);
/** A refusal of a remote git could not reach: `reach` names the class. */
const unreached = (text: string, line: string) => Object.assign(refusal(text), { reach: reachClass(line) });
const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((x, i) => x === b[i]);
/** git's settings for the mirror: no commit-graph, multi-pack-index, or automatic gc is read or written, so nothing but the objects the fetch hashed itself decides the answer. */
const MIRROR_FLAGS = ["-c", "core.commitGraph=false", "-c", "fetch.writeCommitGraph=false", "-c", "gc.auto=0", "-c", "maintenance.auto=false", "-c", "core.multiPackIndex=false"];
/**
 * What the fetch does not trust (RR2-F001): every object is checked as it comes in, and a pack is always kept (`unpackLimit=1`), so the mirror holds no loose object and the check below can refuse any. No proxy and a certificate check, whatever the global settings say.
 */
const FETCH_FLAGS = ["-c", "transfer.fsckObjects=true", "-c", "fetch.fsckObjects=true", "-c", "fetch.unpackLimit=1", "-c", "transfer.unpackLimit=1"];
const REMOTE_FLAGS = ["-c", "http.proxy=", "-c", "http.sslVerify=true"];
/** Failed `landed` checks of one car on one train that close it (RR2-F001), within this window; the failures older than it are forgotten. */
const FAIL_LIMIT = 3, FAIL_WINDOW_MS = 10 * 60_000;
/**
 * ssh for the fetch (RR2-F002): no user configuration (`-F /dev/null`: the train writes `~/.ssh/config`), the known_hosts file the server wrote itself and no other, a host key that must match, no prompt, no proxy, and only the identity files of the user (and the agent keys that match
 * them). The agent and the key files stay reachable by the train: the identity is the user's and the check needs it.
 */
export function sshCommand(knownHosts: string): string {
	const nul = process.platform === "win32" ? "NUL" : "/dev/null";
	const word = (v: string) => (/^[\w./:@+=,-]+$/.test(v) ? v : `'${v.replace(/'/g, `'\\''`)}'`);
	return ["ssh", "-F", nul, "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", word(`UserKnownHostsFile=${knownHosts}`), "-o", `GlobalKnownHostsFile=${nul}`, "-o", "ProxyCommand=none", "-o", "ProxyJump=none", "-o", "IdentitiesOnly=yes"].join(" ");
}

type Kind = "dir" | "file" | "link" | "other" | "none";
const kindOf = (path: string): Kind => { try { const st = lstatSync(path); return st.isSymbolicLink() ? "link" : st.isDirectory() ? "dir" : st.isFile() ? "file" : "other"; } catch { return "none"; } };
const entries = (path: string): string[] => { try { return readdirSync(path).sort(); } catch { return []; } };
const filesUnder = (dir: string, prefix = ""): string[] => entries(dir).flatMap((n) => (kindOf(join(dir, n)) === "dir" ? filesUnder(join(dir, n), `${prefix}${n}/`) : [`${prefix}${n}`]));
/** The settings `git init --bare` writes into a config, and nothing else: a train that wrote one first (a `url.*.insteadOf`, an `include`, a `core.sshCommand`) is seen at once, with no earlier copy to compare to. */
const INIT_KEYS = new Set(["repositoryformatversion", "filemode", "bare", "logallrefupdates", "ignorecase", "precomposeunicode", "symlinks"]);
function strangeConfig(text: string): string | undefined {
	let core = false;
	for (const raw of text.split(/\r?\n/)) {
		const line = raw.trim();
		if (!line) continue;
		if (/^\[core\]$/i.test(line)) { core = true; continue; }
		const m = /^([A-Za-z]+)\s*=\s*(\S+)$/.exec(line);
		if (!core || !m || !INIT_KEYS.has(m[1]!.toLowerCase()) || (m[1]!.toLowerCase() === "repositoryformatversion" && m[2] !== "0") || (m[1]!.toLowerCase() === "bare" && m[2] !== "true")) return line.slice(0, 60);
	}
	return core ? undefined : "no [core]";
}
const PACK_FILE = /^pack-[0-9a-f]{40,64}\.(?:pack|idx|rev)$/;
interface Look1 { refs: string; config: string; head: string; packs: string }
/**
 * What the mirror the server made may hold at each stage of a check (RR2-F001): after `init` nothing but HEAD, config, the empty `objects/info` and `objects/pack`, and `refs`; after the fetch the same plus FETCH_HEAD, the one pack git wrote (its `.pack` and `.idx`), and
 * the one ref `refs/sb/base/<code>`; never an alternates file, a hooks folder, a loose object, `commondir`, `shallow`, a link, or a config or HEAD that is not byte for byte what it was. `before` is the earlier stage's look. Returns what was found wrong, and the look.
 */
function inspectMirror(dir: string, code: string, stage: "init" | "fetch" | "check", before?: Look1): { problems: string[]; look?: Look1 } {
	if (kindOf(dir) !== "dir") return { problems: ["the folder itself"] };
	const bad: string[] = [];
	const top = new Set(["HEAD", "config", "objects", "refs", ...(stage === "init" ? [] : ["FETCH_HEAD"])]);
	for (const n of entries(dir)) if (!top.has(n)) bad.push(n);
	for (const n of ["HEAD", "config"]) if (kindOf(join(dir, n)) !== "file") bad.push(n);
	const objects = join(dir, "objects");
	if (kindOf(objects) !== "dir") bad.push("objects");
	for (const n of entries(objects)) if (n !== "info" && n !== "pack") bad.push(`objects/${n}`);
	if (kindOf(join(objects, "info")) !== "dir") bad.push("objects/info");
	for (const n of entries(join(objects, "info"))) bad.push(`objects/info/${n}`);
	const packDir = join(objects, "pack");
	if (kindOf(packDir) !== "dir") bad.push("objects/pack");
	const packs = entries(packDir);
	for (const n of packs) if (!PACK_FILE.test(n) || kindOf(join(packDir, n)) !== "file") bad.push(`objects/pack/${n}`);
	const names = packs.filter((n) => n.endsWith(".pack"));
	for (const n of names) if (!packs.includes(n.replace(/\.pack$/, ".idx"))) bad.push(`objects/pack/${n} (no index)`);
	if (stage === "init" ? packs.length : names.length !== 1) bad.push(stage === "init" ? "objects/pack (not empty)" : `objects/pack (the fetch of one branch writes one pack, found ${names.length})`);
	const refs = join(dir, "refs");
	if (kindOf(refs) !== "dir") bad.push("refs");
	const refFiles = kindOf(refs) === "dir" ? filesUnder(refs) : [];
	const wanted = stage === "init" ? [] : [`sb/base/${code}`];
	for (const f of refFiles) if (!wanted.includes(f)) bad.push(`refs/${f}`);
	if (stage !== "init" && !refFiles.includes(wanted[0]!)) bad.push(`refs/${wanted[0]} (missing)`);
	if (bad.length) return { problems: bad };
	if (stage === "init") {
		const odd = strangeConfig(readFileSync(join(dir, "config"), "utf8"));
		if (odd) return { problems: [`config: ${odd}`] };
		if (!/^ref: refs\/heads\/[A-Za-z0-9._/-]+\r?\n?$/.test(readFileSync(join(dir, "HEAD"), "utf8"))) return { problems: ["HEAD"] };
	}
	const refValue = refFiles.length ? refFiles.map((f) => readFileSync(join(refs, f), "latin1")).join("|") : "";
	const look: Look1 = { refs: refValue, config: readFileSync(join(dir, "config")).toString("latin1"), head: readFileSync(join(dir, "HEAD")).toString("latin1"), packs: packs.map((n) => `${n}:${lstatSync(join(packDir, n)).size}`).join(",") };
	if (before) {
		if (look.config !== before.config) bad.push("config (changed)");
		if (look.head !== before.head) bad.push("HEAD (changed)");
		if (stage === "check" && look.refs !== before.refs) bad.push("refs (changed)");
		if (stage === "check" && look.packs !== before.packs) bad.push("objects/pack (changed)");
	}
	return { problems: bad, look };
}

/** What of the mirror's config and HEAD differs from the look taken after its init (a file that cannot be read differs). */
function mirrorMoved(dir: string, look: Look1 | undefined): string[] {
	const read = (name: string) => { try { return readFileSync(join(dir, name)).toString("latin1"); } catch { return undefined; } };
	return look ? [...(read("config") !== look.config ? ["config (changed)"] : []), ...(read("HEAD") !== look.head ? ["HEAD (changed)"] : [])] : ["config (no look)"];
}

export class CarBook {
	private readonly cars = new Map<string, Map<string, Held>>();
	private readonly regs = new Map<string, Registration>();
	private readonly bySession = new Map<string, string>();
	private forwards: ForwardRecord[] = [];
	private readonly trains = new Map<string, TrainRecord>();
	/** The remote the first train of each project was opened on in this server's life: a later open that read another one is not trusted for `landed`. An app that is a repository of its own has a remote of its own, kept under `<project>/<app>` (a project's name holds no slash), so the two are never compared with each other. */
	private readonly remotes = new Map<string, string>();
	/** The first kind of each app (`<project>/<app>`) at the first open of this server's life that listed it, with the remote read then (R0802-F001, R0802D-F001): own repository (with its remote or null) or the project's. An app that changes kind later is not trusted for `landed`: its remote has no first value to differ from. An app no open listed yet holds none. */
	private readonly kinds = new Map<string, { own: boolean; url: string | null }>();
	/** When each failed `landed` check of a car (project/train/head) happened, within the window. */
	private readonly failures = new Map<string, number[]>();
	private chain: Promise<unknown> = Promise.resolve();
	private readonly d: BookDeps;
	/** Since when this book holds forwards: none made before it is here, whatever the disk holds (a saved copy gives back slips held, never forwards). */
	private readonly since: number;
	/** What the start took back from the saved copy (todo #189): the restart word of a refusal tells it. */
	private kept: Kept = { kind: "memory" };
	/** The cars a start took back as history, by `<project>\0<key>`: shown `unconfirmed (restart)` until the integrator sets the car again, granting nothing. */
	private readonly unconfirmed = new Map<string, Unconfirmed>();
	/** The slips a start took back as held (one slip to one integrator each): saved again until a live forward or a car of the same head reaches that integrator, or a day after the forward. They grant nothing. */
	private held: SavedForward[] = [];
	private saveQueued = false;
	/** The last failure to write the saved copy, logged once until a write succeeds. */
	private writeFailed: string | undefined;
	/** Settles once the start has taken back what it takes from the saved copy. */
	readonly restored: Promise<void>;

	constructor(deps: BookDeps) { this.d = deps; this.since = deps.startedAt ?? deps.now(); this.restored = this.restore(); }

	// ---- the display journal: written here, read by the yard, never read back (CR-F003)

	private writeCar(project: string, name: string, held: Held) {
		if (name.includes(PAST)) return; // an earlier life of a car: the file of that name shows the life it lives now
		const dir = carsDir(this.d.stateDir, project), root = trainboardDir(this.d.stateDir);
		try {
			writePrivate(join(dir, name), `${JSON.stringify(held.file)}\n`, root);
			if (held.notice) writePrivate(join(dir, noticeName(name)), `${JSON.stringify(held.notice)}\n`, root);
		} catch (error) { this.d.log?.("cars-journal", { error: (error as Error).message.slice(0, 200) }); }
	}

	// ---- the saved copy (todo #189): carstore.ts writes and reads the file, carkeep.ts says what is saved and what a start makes of it: a private resend list, not restored trust.

	/** Takes back what the saved copy holds: its cars as history (`unconfirmed`), its forwards as slips held, and the resend list made of both. Never throws: a copy that fails is logged, and the book starts empty. */
	private restore(): Promise<void> {
		const store = this.d.store;
		if (!store) return Promise.resolve();
		const refuse = (reason: string) => {
			this.kept = { kind: "refused", reason: reason.slice(0, 200) };
			this.d.log?.("cars-store-refused", { reason: reason.slice(0, 200) });
			return Promise.resolve();
		};
		let loaded: Loaded, got: ReturnType<typeof restoredOf>;
		try { loaded = store.load(); } catch (error) { return refuse(`it cannot be read (${(error as Error).message})`); }
		if (loaded.refused !== undefined) return refuse(loaded.refused);
		if (loaded.book === undefined) { this.kept = { kind: "none" }; return Promise.resolve(); }
		try { got = restoredOf(loaded.book, this.d.now()); } catch (error) { return refuse(`its content cannot be read (${(error as Error).message})`); }
		if ("refused" in got) return refuse(got.refused);
		for (const d of got.dropped) this.d.log?.("cars-restore-dropped", { what: d.what.slice(0, 120), why: d.why.slice(0, 300) });
		for (const life of got.lives) this.unconfirmed.set(`${life.project}\0${life.key}`, life);
		this.held = got.held;
		this.kept = { kind: "restored" };
		// One line, and nothing sent: the sessions the resend list names read it themselves (`restartFor`), and the tower's brief counts it (`restartHint`).
		this.d.log?.("cars-store-restored", { cars: got.lives.length, slips: this.restartList().length, omitted: got.omitted, dropped: got.dropped.length });
		// The copy is written again at once, without what was dropped or has aged out.
		this.dirty();
		return Promise.resolve();
	}
	/**
	 * The `restart` section of `cars-read` (todo #189): the lines of the resend list that name the registered caller, by the session id the broker gives it, as its coordinator or its integrator, oldest first and at most `MAX_RESTART_READ`;
	 * undefined when none does. Text for the caller to act on, never a fact: nothing rests on it.
	 */
	async restartFor(secret: unknown): Promise<RestartSection | undefined> {
		const { setter } = await this.who(secret), me = setter.session, expired = this.since + RESTART_KEEP_MS;
		// A day after the start the list is read by nobody (F013): the reply says it expired and names nothing.
		if (this.kept.kind === "restored" && this.d.now() >= expired) return { note: `The resend list the sb server kept at its restart at ${iso(this.since)} expired at ${iso(expired)}: nothing is listed.`, entries: [], expired: iso(expired) };
		const mine = this.restartList().filter((e) => e.coordinator === me || e.integrator === me);
		if (!mine.length) return undefined;
		const note = `A resend list from the sb server's saved copy, not facts: the car slips it held before its restart at ${iso(this.since)} that name you. The coordinator sends each slip to the tower again (call_tower why=shared), the tower forwards it again, and the integrator sets the car from that forward.`;
		return { note, entries: mine.slice(0, MAX_RESTART_READ), ...(mine.length > MAX_RESTART_READ ? { omitted: mine.length - MAX_RESTART_READ } : {}) };
	}
	/** The tower brief's one line while the resend list has any line: how many, and the read that lists them; no car data. */
	restartHint(): string[] {
		const n = this.restartList().length;
		return n ? [`${n} held car slips from before the sb server's restart at ${iso(this.since)}; their coordinators can list them with train_car state=restart (a private resend list, not facts), send them to you again, and you forward them again.`] : [];
	}
	/** The resend list now: none a day after the start (`RESTART_KEEP_MS`), and no line whose forward or car aged out or was taken over. */
	private restartList() {
		const now = this.d.now();
		return now - this.since >= RESTART_KEEP_MS ? [] : restartEntries(this.unconfirmed.values(), this.held, this.reached(), now);
	}
	/** `<head>\0<integrator>` of each forward the tower made in this server's life and each car of the book: what took the place of a slip or a car a start took back. */
	private reached(): Set<string> {
		const out = new Set<string>();
		for (const f of this.forwards) for (const x of f.slips) for (const to of f.to) out.add(`${x.head}\0${to}`);
		for (const lives of this.cars.values()) for (const h of lives.values()) out.add(`${h.file.car.head}\0${h.file.states[0]?.by.session}`);
		return out;
	}
	/** The history a start took back of the cars of a project this session set first, or of a train's own cars: what a reader sees as `unconfirmed (restart)` while the book holds no life of that car (F004). */
	private unconfirmedFor(project: string, match: (u: Unconfirmed) => boolean): CarView[] {
		const live = new Set([...(this.cars.get(project)?.values() ?? [])].map((h) => `${h.file.app}\0${h.file.car.head}`));
		return [...this.unconfirmed.values()].filter((u) => u.project === project && !live.has(`${u.file.app}\0${u.file.car.head}`) && match(u)).map((u) => ({ file: structuredClone(u.file), ...(u.notice ? { notice: structuredClone(u.notice) } : {}), unconfirmed: "restart" as const }));
	}
	/**
	 * Lets go of what aged out (F005): cars ended three days ago or changed a week ago, forwards a day old, trains three days after their open that no kept car rode, the history of a start, and old failed checks; and of a slip held once a live
	 * forward or a car of its head reached its integrator.
	 */
	private reclaim(now: number): void {
		this.forwards = this.forwards.filter((f) => liveForward(f, now));
		const reached = this.reached();
		this.held = this.held.filter((f) => liveForward(f, now) && !reached.has(`${f.slips[0]?.head}\0${f.to[0]}`));
		const rode = new Set<string>();
		for (const [project, lives] of this.cars) {
			for (const [key, h] of lives) {
				if (!liveLife(h.file, now)) { lives.delete(key); continue; }
				const r = h.file.states.find((s) => s.state === "received");
				if (r) rode.add(`${project}/${String(r.train)}`);
			}
			if (!lives.size) this.cars.delete(project);
		}
		for (const [key, t] of this.trains) if (now - Date.parse(t.at) >= TRAIN_KEEP_MS && !rode.has(key)) this.trains.delete(key);
		for (const [key, u] of this.unconfirmed) if (!liveLife(u.file, now, u.endedAt)) this.unconfirmed.delete(key);
		for (const [key, times] of this.failures) if (times.every((t) => now - t >= FAIL_WINDOW_MS)) this.failures.delete(key);
	}
	/** Writes the saved copy once the changes of this turn are made (a microtask): the changes of one turn are one write. */
	private dirty(): void {
		if (!this.d.store || this.saveQueued) return;
		this.saveQueued = true;
		queueMicrotask(() => this.flush());
	}
	/** Lets go of what aged out and writes the saved copy now when a change waits for it (the server's leave). A copy that cannot be written is logged once; the book goes on in memory. */
	flush(): void {
		if (!this.saveQueued) return;
		this.saveQueued = false;
		const now = this.d.now(), store = this.d.store;
		this.reclaim(now);
		if (!store) return;
		const lives: Life[] = [];
		for (const [project, held] of this.cars) for (const [key, h] of held) lives.push({ project, key, file: h.file, ...(h.notice ? { notice: h.notice } : {}) });
		try {
			store.save(savedOf(now, { forwards: this.forwards, lives, unconfirmed: [...this.unconfirmed.values()], held: this.held }, store.maxBytes));
			this.writeFailed = undefined;
		} catch (error) {
			const message = (error as Error).message.slice(0, 200);
			if (message !== this.writeFailed) this.d.log?.("cars-store-write", { error: message });
			this.writeFailed = message;
		}
	}

	// ---- facts the server itself records

	/** A forward the tower's code stamped. Called by the tower tools of the server, never by a session. Only a text that carries slips is kept. */
	noteForward(f: { fwd: string; from: string; to: string[]; text: string }): void {
		const slips = slipsInText(f.text);
		if (!slips.length) return;
		this.forwards = [...this.forwards.filter((x) => this.d.now() - x.at < KEEP_MS), { fwd: f.fwd, from: f.from, to: f.to.slice(0, 20), slips, at: this.d.now() }].slice(-MAX_FORWARDS);
		this.dirty();
	}
	/** The newest forward of this head to this session, with the slip it carries. */
	forwardOf(head: string, to: string): (ForwardRecord & { slip: SlipFacts }) | undefined {
		for (const f of [...this.forwards].reverse()) {
			const slip = f.slips.find((x) => x.head === head);
			if (slip && this.d.now() - f.at < KEEP_MS && f.to.includes(to)) return { ...f, slip };
		}
		return undefined;
	}
	/** The remote of the project whose checkout is `checkout`, read the way `landed` will fetch it; undefined when there is none or it is no safe URL. Read at the open, before the train exists. */
	async remoteOf(checkout: string | undefined): Promise<string | undefined> {
		if (!checkout || !isAbsolute(checkout)) return undefined;
		try { return safeUrl((await this.d.git(checkout, ["config", "--get", "remote.origin.url"])).trim()); } catch { return undefined; }
	}
	/** The first remote `remoteOf` reads in the folders of an app's own repository (`appRepos`: the checkout's, then the main checkout's). */
	private async ownRemote(repos: readonly string[]): Promise<string | undefined> {
		for (const repo of repos) { const url = await this.remoteOf(repo); if (url) return url; }
		return undefined;
	}
	/**
	 * Whether the project's own git says `app` is a submodule though no checkout of it is found (R0802-F002: `git submodule deinit`, a clone without `--recurse-submodules`): the app's `dir`, or a folder above it below the root, is a gitlink in the index of `checkout` (mode 160000) or a
	 * `path` of its `.gitmodules`. Such an app's commits are not the project's, and no remote of its own can be read: it is its own repository with no remote, and the project's remote does not stand in.
	 */
	private async gitlink(checkout: string, app: string): Promise<boolean> {
		const { root, paths } = appLinkPaths(checkout, app);
		if (!paths.length) return false;
		const named = new Set(gitmodulesPaths(root));
		if (paths.some((p) => named.has(p))) return true;
		for (const path of paths) {
			// An entry of the index at exactly this path (a folder of the project has none), then its mode: one line, whatever the folder holds.
			try {
				await this.d.git(root, ["rev-parse", "--verify", "-q", `:0:${path}`]);
				if ((await this.d.git(root, ["--literal-pathspecs", "ls-files", "-s", "-z", "--", path])).split("\0").some((line) => line.startsWith("160000 ") && line.split("\t")[1] === path)) return true;
			} catch { /* no entry at this path */ }
		}
		return false;
	}
	/**
	 * The remote of each app of the checkout's apps.json that is a repository of its own (`appRepos`: a git submodule of the project, whose commits are not on the project's remote; R0801-F004): `remote.origin.url` of the app's checkout inside the project's, read the way
	 * `remoteOf` reads the project's, and null when that names none that is safe to fetch from, or when the app is a submodule with no checkout (`gitlink`). An app that is not listed has the project's commits and the project's remote. Read at the open with `remoteOf`, before the train exists.
	 */
	async appRemotesOf(checkout: string | undefined): Promise<Record<string, string | null>> {
		if (!checkout || !isAbsolute(checkout)) return {};
		const apps = readApps(checkout), out: [string, string | null][] = [];
		// One git at a time: a project of many submodule apps starts no burst of processes at an open.
		for (const name of new Set(apps.ok ? apps.apps.flatMap((a) => (typeof a.name === "string" ? [a.name] : [])) : [])) {
			const repos = appRepos(checkout, name);
			if (repos.length) out.push([name, (await this.ownRemote(repos)) ?? null]);
			else if (await this.gitlink(checkout, name)) out.push([name, null]);
		}
		return Object.fromEntries(out);
	}
	/** The names the checkout's apps.json lists (none when it is missing or unreadable). */
	async appNamesOf(checkout: string | undefined): Promise<string[]> {
		if (!checkout || !isAbsolute(checkout)) return [];
		const apps = readApps(checkout);
		return [...new Set(apps.ok ? apps.apps.flatMap((a) => (typeof a.name === "string" ? [a.name] : [])) : [])];
	}
	/** A train the tower opened. The first note of a code is kept: a repeated open (the opener's ledger answers it) does not change what was read at the first. */
	noteTrain(t: Omit<TrainRecord, "at">): void {
		const key = `${t.project}/${t.code}`;
		if (this.trains.has(key)) return;
		this.trains.set(key, { ...t, heads: [...new Set(t.heads)].slice(0, 64), at: iso(this.d.now()) });
		if (t.url && !this.remotes.has(t.project)) this.remotes.set(t.project, t.url);
		for (const app of new Set([...(t.apps ?? []), ...Object.keys(t.appUrls ?? {})])) {
			const k = `${t.project}/${app}`;
			if (!this.kinds.has(k)) this.kinds.set(k, t.appUrls && Object.hasOwn(t.appUrls, app) ? { own: true, url: t.appUrls[app] ?? null } : { own: false, url: null });
		}
		for (const [app, url] of Object.entries(t.appUrls ?? {})) if (url && !this.remotes.has(`${t.project}/${app}`)) this.remotes.set(`${t.project}/${app}`, url);
	}
	trainOf(project: string, code: string): TrainRecord | undefined { return this.trains.get(`${project}/${code}`); }
	/**
	 * What the refusal of a forward this book does not hold adds while a forward made before the server's start would still be kept (todo #154; live, 0.75.0: a slip forwarded 8 minutes before an install restarted the server could be neither received nor
	 * returned, and the refusal named no cause). Since todo #189 a start that took back its saved copy keeps a private resend list, which the coordinator reads with `train_car state=restart`, so this says so; else that the start may have lost
	 * the forward (it had no copy or refused it). The tower's forward to this server is the fact, so the way back is that forward again. After `KEEP_MS` no earlier forward would count, and nothing is added.
	 */
	private restartWord(): string {
		const k = this.kept, way = ": ask the car's coordinator to send its slip to the tower again (call_tower why=shared); the tower forwards it again, and then the state is set.", at = iso(this.since);
		if (this.d.now() - this.since >= KEEP_MS) return "";
		if (k.kind === "memory") return ` The sb server started at ${at} and keeps a tower's forwards in memory only, so a forward made before that is gone with the restart${way}`;
		if (k.kind === "restored") return ` The sb server started at ${at} and holds no forward made before that; the slips it held then are a private resend list their coordinator reads with train_car state=restart (a car of such a slip shows unconfirmed (restart) until then)${way}`;
		return ` The sb server started at ${at} and ${k.kind === "refused" ? `could not restore its saved book (${k.reason})` : "found no saved book of forwards"}, so a forward made before that may be gone${way}`;
	}

	// ---- the registration: defense in depth

	/**
	 * Hands the pi process its secret, once. The session must be live, in a pane Herdr knows, and `pid` one of that pane's foreground processes with the start time the server reads for it. A registration whose process still runs in the pane is not replaced
	 * (by that process or by another); a pi that started again (a new pid) replaces the old one. This proves nothing about who asks (the caller can name all of it); see the header.
	 */
	async register(req: { session: unknown; pid: unknown; started?: unknown; pane: unknown }): Promise<{ secret: string }> {
		const session = req.session, pid = req.pid, pane = req.pane;
		if (!text(session, 128) || !Number.isSafeInteger(pid) || (pid as number) <= 1 || !text(pane, 64)) throw refusal("sb: cars-register needs the session id, the pid of the pi and its pane");
		if (!text(req.started, 128)) throw refusal("sb: cars-register needs the start time of the pi process (started)");
		const started = req.started;
		const look = await this.d.look(session);
		if (!look) throw refusal(`sb: session ${session} is not live on the net, so it cannot register`);
		if (look.pane !== pane) throw refusal(`sb: session ${session} does not run in pane ${pane}`);
		if (!look.foreground.includes(pid as number)) throw refusal(`sb: pid ${pid} is not a foreground process of pane ${pane}; only the pi of the pane registers`);
		const real = this.d.startOf(pid as number);
		if (real === undefined) throw refusal(`sb: the start time of pid ${pid} cannot be read, so it cannot register`);
		if (real !== started) throw refusal(`sb: pid ${pid} started at ${real}, not ${started}`);
		const known = this.bySession.get(session), old = known ? this.regs.get(known) : undefined;
		if (old && look.foreground.includes(old.pid) && this.d.startOf(old.pid) === old.started) throw refusal(`sb: session ${session} is already registered to a live process (pid ${old.pid}); a registration is not replaced while that process runs`);
		if (known) this.regs.delete(known);
		const secret = this.d.secret?.() ?? randomBytes(32).toString("hex");
		this.regs.set(secret, { session, pid: pid as number, started, pane, at: this.d.now() });
		this.bySession.set(session, secret);
		this.d.log?.("cars-register", { session: session.slice(0, 40), pid: pid as number, pane });
		return { secret };
	}
	/** Whether the server holds this secret (a pi asks, to register again after a restart). */
	check(secret: unknown): boolean { return typeof secret === "string" && this.regs.has(secret); }

	/**
	 * The session a secret is, when it is the registration of a live process of a main or a train (`who`), else why not: a ward's add, list and stop ask it (watchesops.ts, docs/how-it-works.md#ward-a-plain-pane). Defense in depth, not proof,
	 * as above: a process of the same user can read another's memory.
	 */
	async sessionOf(secret: unknown): Promise<{ session: string; role: "main" | "train"; workspace?: string } | string> {
		if (!this.check(secret)) return "sb: this request is not from a registered session: use the main's own pi session";
		try { const { setter } = await this.who(secret); return { session: setter.session, role: setter.role as "main" | "train", workspace: setter.workspace }; } catch (error) { return (error as Error).message; }
	}
	/** Who a secret is: the registration, checked against what Herdr and the broker say now. */
	private async who(secret: unknown): Promise<{ reg: Registration; setter: Setter; look: Look; train?: { project: string; code: string } }> {
		const unregistered = "sb: this request is not from a registered session: a car state is set from the pi session itself with the train_car tool";
		if (typeof secret !== "string") throw refusal(unregistered);
		const reg = this.regs.get(secret);
		if (!reg) throw refusal(unregistered);
		let look = await this.d.look(reg.session);
		// During a broker reconnect a live pi can be missing from the list. An empty process-info is also inconclusive. Re-read once, never on evidence of a different pane or process.
		if (!look || (look.pane === reg.pane && !look.foreground.length)) look = await this.d.look(reg.session);
		const deny = (leg: string, message: string) => {
			this.d.log?.("cars-identity-refused", { session: reg.session.slice(0, 40), pid: reg.pid, pane: reg.pane, seenPane: look?.pane ?? "none", foreground: look?.foreground.slice(0, 12).join(",") || "none", leg });
			return refusal(`sb: ${message}`);
		};
		const changed = `session ${reg.session} is not the process that registered (it ended or moved)`;
		if (!look) throw deny("not-located", `cannot locate registered session ${reg.session} on the net in a Herdr pane; try again in a minute`);
		if (look.pane !== reg.pane) throw deny("pane", changed);
		if (!look.foreground.length) throw deny("no-foreground", `cannot verify the foreground of pane ${reg.pane} for session ${reg.session}; try again in a minute`);
		if (!look.foreground.includes(reg.pid)) throw deny("pid", changed);
		const started = this.d.startOf(reg.pid) ?? await this.d.pendingStart?.(reg.pid);
		if (this.regs.get(secret) !== reg) throw refusal(unregistered);
		if (started === undefined) throw deny("no-start", `cannot verify when pid ${reg.pid} started; try again in a minute`);
		if (started !== reg.started) throw deny("start", changed);
		const role = look.role === "train" ? "train" : look.role === "main" ? "main" : undefined;
		if (!role) throw refusal(`sb: session ${look.name} is neither a train nor a main (its role is ${look.role ?? "none"})`);
		if (role === "train" && !look.train) throw refusal(`sb: session ${look.name} is a train with no train token`);
		// A pane token is Herdr state any process of the user can write: the train is the session this server opened for that code, not the one whose pane says so.
		if (role === "train" && this.trainOf(look.train!.project, look.train!.code)?.session !== reg.session) throw refusal(`sb: this server did not open train ${look.train!.code} of project ${look.train!.project} for session ${reg.session}${this.d.store && this.d.now() - this.since < KEEP_MS ? `. The sb server started at ${iso(this.since)} and holds no train's open from before that: it takes this train back, with this session and no new tab, once its integrator asks the tower to open train ${look.train!.code} again on the same manifest (the same base and cars) while this session runs in this pane; tell the tower (call_tower why=blocked) quoting this refusal. A train taken back reads no remote, so landed cannot be checked for it` : ""}`);
		return { reg, setter: { role, name: look.name, session: reg.session, ...(look.workspace ? { workspace: look.workspace } : {}) }, look, ...(look.train ? { train: look.train } : {}) };
	}

	// ---- reading

	/** The newest `MAX_FILES` car files of a project with their notice records: for the sender's own bookkeeping and the tests. A caller over the socket gets `readFor`. */
	read(project: string): CarView[] {
		return newestFiles([...(this.cars.get(project)?.values() ?? [])]).map((h) => ({ file: structuredClone(h.file), ...(h.notice ? { notice: structuredClone(h.notice) } : {}) }));
	}
	/** The book's own record of one car (no copy; read only): the yard's notice line comes from here, and from the journal on disk only for a car this server's life has not seen (TB-F005). */
	viewOf(project: string, app: string, head: string): CarView | undefined {
		let name: string;
		try { name = carFileName(app, head); } catch { return undefined; }
		const held = this.cars.get(project)?.get(name);
		return held && held.file.app === app && held.file.car.head === head ? { file: held.file, ...(held.notice ? { notice: held.notice } : {}) } : undefined;
	}
	/**
	 * The cars a registered session may see (`cars-read`): a train sees, in its own project, the cars of its manifest, each in the life it acts on (`lifeFor`); the integrator sees the cars a tower forwarded to it and the ones it set, every life of each,
	 * the newest `MAX_FILES` of them. The guard asks for nothing else.
	 */
	async readFor(req: { secret: unknown; project: unknown }): Promise<CarView[]> {
		const { setter, train } = await this.who(req.secret);
		if (!isName(req.project)) throw refusal("sb: cars-read needs a project (a path-safe name)");
		const project = req.project, view = (h: Held): CarView => ({ file: structuredClone(h.file), ...(h.notice ? { notice: structuredClone(h.notice) } : {}) });
		if (setter.role === "train") {
			if (project !== train!.project) throw refusal(`sb: this train works for project ${train!.project}, not ${project}`);
			const heads = [...new Set(this.trainOf(project, train!.code)?.heads ?? [])], code = train!.code;
			return [...heads.flatMap((head) => { const life = this.lifeFor(project, head, code); return life ? [view(life[1])] : []; }), ...this.unconfirmedFor(project, (u) => heads.includes(u.file.car.head) && u.file.states.some((s) => s.state === "received" && s.train === code))];
		}
		const mine = (h: Held) => h.file.states.some((s) => s.by.session === setter.session) || this.forwardOf(h.file.car.head, setter.session) !== undefined;
		return [...newestFiles([...(this.cars.get(project)?.values() ?? [])].filter(mine)).map(view), ...this.unconfirmedFor(project, (u) => u.file.states[0]?.by.session === setter.session)];
	}
	/**
	 * The life of a car (by its head) a train acts on and reads: the newest one the integrator received for this train, else the life the car lives now. A car that was dropped and then sent again rides another train in a new life (#14),
	 * and the train that dropped it still reads, and waits for, the state it set.
	 */
	private lifeFor(project: string, head: string, code: string): [string, Held] | undefined {
		const lives = [...(this.cars.get(project)?.entries() ?? [])].filter(([, h]) => h.file.car.head === head);
		const newest = (list: typeof lives) => list.reduce<(typeof lives)[number] | undefined>((top, life) => (top && changedAt(top[1]) >= changedAt(life[1]) ? top : life), undefined);
		return newest(lives.filter(([, h]) => h.file.states.some((s) => s.state === "received" && s.train === code))) ?? newest(lives);
	}
	/** Every state whose notice is not yet told, oldest first, for the sender. */
	pending(): { project: string; name: string; file: CarFile; entry: StateEntry; notice?: StateNotice }[] {
		const out: { project: string; name: string; file: CarFile; entry: StateEntry; notice?: StateNotice }[] = [];
		for (const [project, held] of this.cars) {
			for (const [name, h] of held) {
				for (const entry of h.file.states) {
					const notice = h.notice?.states[entry.state];
					if (notice?.deliveredAt) continue;
					out.push({ project, name, file: h.file, entry, ...(notice ? { notice } : {}) });
				}
			}
		}
		return out.sort((a, b) => a.entry.at.localeCompare(b.entry.at));
	}
	/**
	 * The life a state entry belongs to, wherever the book keeps it now: a new life of the car moves the one before to `<name>#<n>` (#14), maybe while the sender awaits a send of that earlier life (car-forward-F001). A life's later states keep the entries of its
	 * earlier ones (`addState` copies the list, not the entries), so the entry names its life and no other.
	 */
	private lifeOf(project: string, name: string, entry: StateEntry): [string, Held] | undefined {
		for (const [key, held] of this.cars.get(project) ?? []) if ((key === name || key.startsWith(`${name}${PAST}`)) && held.file.states.includes(entry)) return [key, held];
		return undefined;
	}
	/** The notice record of one state of the life `entry` was set in, as it is now. */
	noticeOf(project: string, name: string, entry: StateEntry): StateNotice | undefined { return this.lifeOf(project, name, entry)?.[1].notice?.states[entry.state]; }
	/** Changes the notice record of one state of the life `entry` was set in (the sender is the only caller) and writes it. */
	updateNotice(project: string, name: string, entry: StateEntry, change: (record: StateNotice) => void): void {
		const life = this.lifeOf(project, name, entry);
		if (!life) return;
		const [key, held] = life, state = entry.state;
		const notice: NoticeRecord = held.notice ?? { v: 1, states: {} };
		const record: StateNotice = notice.states[state] ?? { attempts: [] };
		change(record);
		notice.states[state] = record;
		held.notice = notice;
		this.writeCar(project, key, held);
		this.dirty();
	}

	// ---- setting a state

	/**
	 * Sets are taken one at a time. The git check at `received` (`unlanded`, a fetch of the base) runs before the request joins that queue, since it reads nothing the book holds: a train's `landed` behind a few receipts is not held up by their fetches
	 * (car-forward-F002). Inside the queue the check runs again only when the book changed in between so that the receipt needs it and it was not run.
	 */
	set(req: SetRequest): Promise<SetResult> {
		const run = this.precheck(req).then((checked) => {
			const next = this.chain.then(() => this.setNow(req, checked));
			this.chain = next.catch(() => undefined);
			return next;
		});
		return run;
	}
	/** The check at `received` of a receipt that would start a car or a life, run outside the queue. Anything other than the check's own refusal is left for `setNow` to say. */
	private async precheck(req: SetRequest): Promise<Checked | undefined> {
		if (req.state !== "received" || !isObject(req.car) || !SHA_RE.test(String(req.car.head))) return undefined;
		const head = String(req.car.head);
		let found: { setter: Setter; look: Look } | undefined;
		try { found = await this.who(req.secret); } catch { return undefined; }
		const project = req.car.project, sent = this.forwardOf(head, found.setter.session);
		if (found.setter.role !== "main" || !isName(project) || !sent || sent.slip.over) return undefined;
		const name = carFileName(sent.slip.app, head);
		if (!this.startsLife(project, name, sent.at)) return undefined;
		return { head, app: sent.slip.app, ...(await this.unlanded(project, sent.slip.app, head, sent.slip.tickets[0] ?? name, found.look)) };
	}
	/** Whether a receipt now would start the car or a new life of it (no car under `name`, or one that ended before the forward). */
	private startsLife(project: string, name: string, sentAt: number): boolean {
		const file = this.cars.get(project)?.get(name)?.file, ended = file ? endOf(file) : undefined;
		return !file || (ended !== undefined && sentAt > Date.parse(ended.at));
	}

	private async setNow(req: SetRequest, checked?: Checked): Promise<SetResult> {
		const { setter, train, look } = await this.who(req.secret);
		const state = req.state, fields = isObject(req.fields) ? { ...req.fields } : {};
		const bad = validateStateFields(state, fields);
		if (bad.length) throw refusal(bad.join("; "));
		const car = req.car;
		if (!isObject(car) || !SHA_RE.test(String(car.head))) throw refusal("sb: car needs a 40-hex head");
		const head = car.head;
		const project = setter.role === "train" ? train!.project : car.project;
		if (!isName(project)) throw refusal("sb: car needs a project (a path-safe name)");
		if (setter.role === "train" && car.project !== undefined && car.project !== project) throw refusal(`sb: this train works for project ${project}, not ${String(car.project)}`);
		if (setter.role === "train" && state === "received") throw refusal("sb: only the integrator sets received");

		let file: CarFile | undefined, name: string, held: Held | undefined, label: string, before: Held | undefined, unchecked: string | undefined;
		if (setter.role === "main") {
			// The integrator's: the slip arrived as a tower's forward to this session; the car is what that slip says, and the session that sent it to the tower is the coordinator. Nothing of the car comes from the caller.
			const sent = this.forwardOf(head, setter.session);
			if (!sent && state !== "received") this.expiredForward(project, head, setter.session, state);
			if (!sent) throw refusal(`sb: no forward by a tower carries head ${head.slice(0, 12)} to this session: a car slip reaches the integrator only as a forward from sb or the tower (the code stamps fwd-from).${this.restartWord()}`);
			const slip = sent.slip;
			if (slip.over) throw refusal(slip.over);
			name = carFileName(slip.app, head);
			held = this.cars.get(project)?.get(name);
			file = held?.file;
			label = slip.tickets[0] ?? name;
			const claims: [string, boolean][] = [["app", car.app === undefined || car.app === slip.app], ["tickets", car.tickets === undefined || same(car.tickets, slip.tickets)], ["branch", car.branch === undefined || car.branch === slip.branch], ["coordinator", car.coordinator === undefined || car.coordinator === slip.coordinator]];
			const off = claims.find(([, ok]) => !ok);
			if (off) throw refusal(`sb: car ${label} does not match the forwarded slip: ${off[0]} differs from what the slip the tower forwarded says`);
			// A forward the tower made after the car ended is its coordinator sending the same head again (#14): the car starts a new life, and the state set here is its first. A landed car is not received again in any life (#15); returned, it tells the coordinator so.
			const ended = file ? endOf(file) : undefined;
			// Only a state at receipt starts a life: a car is dropped or landed in the life it was received in.
			if (ended && sent.at > Date.parse(ended.at) && (state === "received" || state === "returned")) {
				if (ended.state === "landed" && state === "received") throw refusal(landedWord(label, head, `landed in ${String(ended.version).slice(0, 60)}`));
				// A train reads the life received for its own code (`lifeFor`), so a new life does not ride a train an earlier life of the car left.
				const rode = [...(this.cars.get(project)?.entries() ?? [])].some(([key, h]) => (key === name || key.startsWith(`${name}${PAST}`)) && h.file.states.some((s) => s.state === "received" && s.train === fields.train));
				if (state === "received" && rode) throw refusal(`sb: car ${label} rode train ${String(fields.train)} in an earlier life and left it; received names the train it rides now`);
				before = held;
				held = file = undefined;
			}
			const receipt = file?.states.find((s) => s.state === "received");
			if (receipt && state === "received") throw refusal(`sb: car ${label} is already received`);
			if (!receipt && (state === "dropped" || state === "landed")) throw refusal(`sb: car ${label} was never received, so it is on no train`);
			if (!slip.coordinator) throw refusal("sb: the slip names no coordinator");
			if (receipt) await this.endsReceived(project, file!, receipt, setter, state, fields, head, label, look);
			else if (slip.coordinator !== sent.from) {
				const word = coordinatorWord(label, slip.coordinator, sent.from);
				if (state === "received") throw refusal(word);
				// A returned car goes to the session that really sent it, with the word.
				fields.reason = word;
			}
			if (state === "received" && !file) unchecked = checked && checked.head === head && checked.app === slip.app ? checked.unchecked : (await this.unlanded(project, slip.app, head, label, look)).unchecked;
			file ??= emptyCar({ project, app: slip.app, tickets: slip.tickets, branch: slip.branch, head, coordinator: sent.from });
		} else {
			// A train's claim, limited to its own train: the car is one of the manifest the server was handed at the open, and the integrator received it.
			const record = this.trainOf(project, train!.code)!;
			if (fields.carrier !== undefined && fields.carrier !== record.code) throw refusal(`sb: this train sets only its own cars: carrier must be ${record.code}`);
			if (!record.heads.includes(head)) throw refusal(`sb: car with head ${head.slice(0, 12)} is not in the manifest of train ${train!.code}: the server read the cars of the manifest at the open, and a train sets only those`);
			const life = this.lifeFor(project, head, train!.code);
			held = life?.[1];
			file = held?.file;
			name = life?.[0] ?? head;
			label = file?.car.tickets[0] ?? head.slice(0, 12);
			if (!file) throw refusal(`sb: car with head ${head.slice(0, 12)} is not in the book of project ${project}: only a car the integrator received can be set`);
			const receipt = file.states.find((s) => s.state === "received");
			if (!receipt) throw refusal(`sb: car ${label} was never received, so it is on no train`);
			// The manifest is the tower's text, so it alone gives no right: the integrator this train was opened for must have received the car for this train.
			if (receipt.train !== train!.code && fields.carrier === undefined) throw refusal(`sb: car ${label} was not received for train ${train!.code} (the integrator received it for ${String(receipt.train).slice(0, 40)}), so this train does not set it`);
			if (receipt.by.session !== record.integrator) throw refusal(`sb: car ${label} was not received by this train's integrator, so this train does not set it`);
			if (receipt.train !== train!.code) {
				const booked = this.trainOf(project, String(receipt.train)), live = booked && await this.trainLive(booked);
				if (live) throw refusal(live);
			}
			if (state === "dropped" && (!isAbsolute(String(fields.evidence)) || !this.d.exists(String(fields.evidence)))) throw refusal(`sb: dropped.evidence ${String(fields.evidence).slice(0, 200)} is not a file that exists (give its absolute path)`);
			if (state === "landed") await this.landed(project, record, head, String(fields.commit), label, file.app);
		}
		let next: CarFile;
		try { next = addState(file, { state, fields, by: setter, at: iso(this.d.now()) }); } catch (error) { throw refusal((error as Error).message); }
		// A new life starts with a notice record of its own, written at once so the journal never shows the new file beside the old life's record.
		const entry = next.states.at(-1)!, stored: Held = { file: next, ...(held?.notice ? { notice: held.notice } : before ? { notice: { v: 1, states: {} } } : {}) };
		this.keep(project, name, stored, before, label);
		let notice: string | undefined;
		try { notice = stateLine(next, entry); } catch { notice = undefined; }
		return { state, at: entry.at, file: name, coordinator: next.coordinator, ...(notice ? { notice } : {}), ...(unchecked ? { unchecked } : {}) };
	}

	/** A state set: the life goes into the book (a new life after the one `before` it), the history a start took back of the car goes, and the journal, the saved copy and the sender hear of it. */
	private keep(project: string, name: string, stored: Held, before: Held | undefined, label: string): void {
		const next = stored.file, forProject = this.cars.get(project) ?? new Map<string, Held>();
		if (before) {
			// The new life goes last in the book, where a new car would, and the life before right after it under a key of its own: a reader that takes the first entry of a head (a client older than lives, `.find`) gets the life the car lives now (car-forward-F004).
			const past = `${name}${PAST}${[...forProject.keys()].filter((k) => k.startsWith(`${name}${PAST}`)).length + 1}`;
			forProject.delete(name);
			forProject.set(name, stored);
			forProject.set(past, before);
		} else forProject.set(name, stored);
		this.cars.set(project, forProject);
		// The car is this book's again: the history a start took back of it is replaced (F001).
		for (const [key, u] of this.unconfirmed) if (u.project === project && u.file.app === next.app && u.file.car.head === next.car.head) this.unconfirmed.delete(key);
		this.writeCar(project, name, stored);
		this.dirty();
		this.d.log?.("cars-set", { project, state: next.states.at(-1)!.state, car: label.slice(0, 40) });
		queueMicrotask(() => this.d.onChange?.());
	}
	/**
	 * `train end --outcome landed` (cli.mjs, traincmds.ts; live 2026-12-03): a train lost in a restart, whose session is gone, ended by hand. Each car its integrator received for that train in this server's life that has not ended lands in the commit the end
	 * names, with its notice, as that integrator's own `landed` would set it (`version` the caller's, else `train <code>`), after the same check (`landedNow`). The end is read from `end.json` beside the train's board, which a process of the same user can write:
	 * it only says which cars to try, and git, run here, decides each. What landed and what was refused, with why.
	 */
	async landEnded(req: { project: unknown; train: unknown; version?: unknown }): Promise<{ landed: string[]; refused: string[] }> {
		const project = req.project, code = req.train;
		if (!isName(project) || !isCode(code)) throw refusal("sb: cars-ended needs a project and a train code");
		const end = this.trainEnded(project, code);
		if (end?.outcome !== "landed" || !end.commit) throw refusal(`sb: train ${code} was not ended by train end with outcome landed, so none of its cars lands by it`);
		const version = typeof req.version === "string" && req.version.trim() && req.version.length <= 128 ? req.version.trim() : `train ${code}`, out = { landed: [] as string[], refused: [] as string[] };
		for (const [name, held] of [...(this.cars.get(project)?.entries() ?? [])]) {
			const file = held.file, receipt = file.states.find((s) => s.state === "received");
			if (name.includes(PAST) || receipt?.train !== code || endOf(file)) continue;
			const label = file.car.tickets[0] ?? name;
			await (this.chain = this.chain.then(async () => {
				if (this.cars.get(project)?.get(name) !== held) return void out.refused.push(`${label}: its state changed meanwhile`);
				const look = await this.d.look(receipt.by.session);
				await this.landedNow(project, this.trainOf(project, code), look, file.car.head, end.commit!, label, file.app, code);
				const next = addState(file, { state: "landed", fields: { version, commit: end.commit }, by: { ...receipt.by }, at: iso(this.d.now()) });
				this.keep(project, name, { file: next, ...(held.notice ? { notice: held.notice } : {}) }, undefined, label);
				out.landed.push(label);
			}).catch((error: Error) => void out.refused.push(`${label}: ${error.message.replace(/^sb: /, "").slice(0, 300)}`)));
		}
		return out;
	}
	/** How `train end` ended a train (`end.json` beside its board), when it did and its board was not written after (a train that resumed); otherwise undefined. */
	private trainEnded(project: string, code: string): BoardEnd | undefined {
		try {
			const file = boardPath(this.d.stateDir, project, code), board = readBoard(file), end = readEnd(file).end;
			return board.ok ? boardEnd(board.board, end) : undefined;
		} catch { return undefined; }
	}
	/**
	 * The check of a `landed` commit (`landed`): against the base and remote the open read, when this server holds the open; else, for a train `train end` ended, against the base and remote the integrator's workspace checkout names now, read as the check at
	 * `received` reads them (`baseOf`).
	 */
	private async landedNow(project: string, record: TrainRecord | undefined, look: Look | undefined, head: string, commit: string, label: string, app: string, code: string): Promise<void> {
		if (record) return this.landed(project, record, head, commit, label, app);
		if (!look) throw refusal(`sb: the integrator that received ${label} is not running, so the base of its workspace checkout cannot be read: it sets the car with train_car landed`);
		const where = await this.baseOf(look, app);
		if ("unread" in where) throw refusal(`sb: the remote of ${where.own ? `app ${app.slice(0, 64)}'s own repository in ` : ""}the integrator's workspace checkout could not be read, so ${label}'s commit cannot be checked`);
		if ("refused" in where) throw refusal(`sb: ${where.refused}, so ${label}'s commit cannot be checked`);
		await this.landed(project, { project, code, session: "", pane: "", integrator: look.id, base: where.base, heads: [head], at: iso(this.d.now()), ...(where.own ? { appUrls: { [app]: where.url } } : { url: where.url }) }, head, commit, label, app);
	}
	/**
	 * The integrator ends a car it received (boss W45): only once the train it was received for is gone, since a live train sets its cars' fates itself (`trainLive`); with no
	 * record of the open (never opened here, or this server started again since) `dropped` and `returned` are let through, and `landed` is refused, since the base and remote its commit is checked against were read at that open. `landed` is the
	 * same git check a train's is. A car already ended is not ended again.
	 */
	private async endsReceived(project: string, file: CarFile, receipt: StateEntry, setter: Setter, state: CarState, fields: Record<string, unknown>, head: string, label: string, look: Look): Promise<void> {
		const ended = endOf(file);
		if (ended) throw refusal(`sb: car ${label} is already ${ended.state}`);
		if (receipt.by.session !== setter.session) throw refusal(`sb: car ${label} was received by ${receipt.by.name}, not this session: the integrator that received a car ends it`);
		const booked = this.trainOf(project, String(receipt.train)), code = String(fields.carrier ?? receipt.train);
		const record = fields.carrier === undefined ? booked : this.trainOf(project, code);
		// A train `train end` ended that this server holds no open of: its integrator sets its cars' fates, `landed` checked against its workspace checkout (`landedNow`); a carrier that names that train is the same.
		const byEnd = !record && code === String(receipt.train) && this.trainEnded(project, code) !== undefined;
		if (!record && !byEnd && (fields.carrier !== undefined || state === "landed")) throw refusal(`sb: this server holds no open of train ${code} (it was never opened here, or the server started again since): a train whose session is gone is ended with cli.mjs train end, and then its integrator sets its cars' fates; if the car rode another train, give its code in carrier`);
		if (fields.carrier !== undefined && record) {
			if (!record.heads.includes(head)) throw refusal(`sb: car ${label}'s head ${head} is not in the manifest of carrier ${code}`);
			if (record.integrator !== setter.session) throw refusal(`sb: carrier ${code} was opened for another integrator`);
		}
		for (const t of new Set([booked, record])) if (t) { const live = await this.trainLive(t); if (live) throw refusal(live); }
		if (state === "dropped" && (!isAbsolute(String(fields.evidence)) || !this.d.exists(String(fields.evidence)))) throw refusal(`sb: dropped.evidence ${String(fields.evidence).slice(0, 200)} is not a file that exists (give its absolute path)`);
		if (state === "landed") await this.landedNow(project, record, look, head, String(fields.commit), label, file.app, code);
	}

	/**
	 * The refusal of an integrator's state for a car it received whose forward the server no longer holds (TCR-F002): a forward counts `KEEP_MS` and the newest `MAX_FORWARDS`, and a train that runs long or stalls outlives it. The car's identity
	 * still comes from a forward alone, so nothing is set; the word says why and the way back, a forward of the slip again. A car this session did not receive, or one that ended, gets the refusal it would get anyway.
	 */
	private expiredForward(project: string, head: string, session: string, state: CarState): void {
		const held = [...(this.cars.get(project)?.entries() ?? [])].find(([key, h]) => !key.includes(PAST) && h.file.car.head === head)?.[1], file = held?.file;
		const receipt = file?.states.find((s) => s.state === "received");
		if (!file || !receipt || receipt.by.session !== session || endOf(file)) return;
		throw refusal(`sb: car ${file.car.tickets[0] ?? head.slice(0, 12)} was received by this session, but the tower's forward of its slip has expired${this.restartWord() ? ` or went with the sb server's restart at ${iso(this.since)}` : ""} (the sb server keeps a forward ${KEEP_MS / 3_600_000} h, and the newest ${MAX_FORWARDS}${this.kept.kind === "memory" ? ", in memory only" : ""}): ask its coordinator ${file.coordinator} to send its slip to the tower again (call_tower why=shared); the tower forwards it again, and then set ${state}`);
	}

	/**
	 * Why the integrator may not end a car of this train yet, or undefined once the train is gone (TCR-F001). The broker's session list alone is no answer: a train's pi that reloads, or a broker that restarts, is missing from it for a while, so a miss there
	 * would read a live train as gone. The pane the server opened the train in is the fact that stays: Herdr lists it with `sb_role=train` and this train's `sb_train` while the train's pi runs, and over its /reload too (presence.ts keeps those tokens), and
	 * its pi clears them when it ends. The train is gone only when that pane is gone or carries something else, and its session does not look up as a train either; a list that cannot be read is no answer, and refuses.
	 */
	private async trainLive(record: TrainRecord): Promise<string | undefined> {
		const code = record.code, unsure = (what: string, error: unknown) => `sb: cannot tell whether train ${code} is live (${what} could not be read: ${String((error as Error)?.message ?? error).slice(0, 200)}): try again; while the train runs, it sets its cars' fates`;
		const live = `sb: train ${code} is live (session ${record.session}, pane ${record.pane}): the train sets its cars' fates; the integrator ends a car it received only once that train is gone (a train whose pi crashed keeps its pane's train tokens until they lapse: close its pane to free its cars)`;
		let pane: PaneFacts | undefined;
		try { pane = await this.d.paneOf(record.pane); } catch (error) { return unsure("Herdr's pane list", error); }
		if (pane?.role === "train" && (!pane.train || (pane.train.project === record.project && pane.train.code === code))) return live;
		let seen: Look | undefined;
		try { seen = await this.d.look(record.session); } catch (error) { return unsure(`session ${record.session}`, error); }
		return seen?.role === "train" ? live : undefined;
	}

	/**
	 * A commit is landed when git, run here, finds it on the real remote's branch of the base. The remote is the one the server read from the tower's checkout at the open, and for a car of an app that is a repository of its own (a submodule of the project) the one it read
	 * from that app's checkout there (`appRemotesOf`, 0.80.2): the app's commits are on no branch of the project's remote. The base is the one the manifest named. The tip of that branch is read by `git ls-remote` run
	 * with no repository (cwd the file system's root, no GIT_DIR, a ceiling there), so no repository configuration is read. The fetch goes into a bare repository the server makes for this check alone under its folder (mode 700), with an empty template, and the folder is
	 * removed after it, so nothing a train wrote there earlier decides the answer (RR-F001, RR-F004). The fetch must bring exactly that tip, every object is checked as it comes in, and the mirror must hold nothing but what init and fetch wrote: the same config, no alternates,
	 * no loose object, packs git wrote (RR2-F001). Not proof against a train that wins a race inside the few seconds of a check, and a refusal does not say it did not: it is the bar, and the refusals are logged. A push the train makes itself to the base counts: the train runs
	 * the merge (§3.3). Failed checks of one car are limited (RR2-F001): three in ten minutes close it until the window passes.
	 */
	private async landed(project: string, record: TrainRecord, head: string, commit: string, label: string, app: string): Promise<void> {
		const key = `${project}/${record.code}/${head}`, now = this.d.now();
		const failed = (this.failures.get(key) ?? []).filter((t) => now - t < FAIL_WINDOW_MS);
		this.failures.set(key, failed);
		const log = (reason: string, shut: boolean) => this.d.log?.("cars-landed-refused", { project, train: record.code, car: label.slice(0, 40), shut, reason: reason.slice(0, 200) });
		if (failed.length >= FAIL_LIMIT) {
			const minutes = Math.max(1, Math.ceil((failed[0]! + FAIL_WINDOW_MS - now) / 60_000));
			const word = `sb: too many failed landed checks of ${label} on train ${record.code} (${FAIL_LIMIT} in ${FAIL_WINDOW_MS / 60_000} minutes); retry in ${minutes} minute${minutes === 1 ? "" : "s"}`;
			log(word, true);
			throw refusal(word);
		}
		try { await this.checkLanded(project, record, commit, label, app); } catch (error) {
			failed.push(now);
			log((error as Error).message, false);
			throw error;
		}
	}
	private async checkLanded(project: string, record: TrainRecord, commit: string, label: string, app: string): Promise<void> {
		const code = record.code, base = record.base;
		if (!base || !BASE_RE.test(base) || base.includes("..")) throw refusal(`sb: the manifest of train ${code} names no usable base (base: <branch>)`);
		// The app was a repository of its own when the train opened: its remote is the one read then, and the project's remote is never asked in its place.
		const own = record.appUrls && Object.hasOwn(record.appUrls, app) ? record.appUrls[app] : undefined, mine = own !== undefined, of = mine ? `app ${app.slice(0, 64)} of project ${project}` : `project ${project}`;
		const url = mine ? own ?? undefined : record.url, remote = remoteWord(mine ? app : undefined);
		if (!url) throw refusal(`sb: the remote of ${of} was not read when train ${code} opened (the open names none or none that is safe to fetch from, or this server learned of the train after a restart), so ${label}'s commit cannot be checked`);
		// R0802-F001: the app was the project's at the first open of this server's life and is a repository of its own now, or the other way round: neither remote has a first value of its kind to differ from, so the change itself is the refusal.
		const then = this.kinds.get(`${project}/${app}`);
		if (then && then.own !== mine) {
			const was = mine ? this.remotes.get(project) : then.url, word = (u: string | null | undefined, its: boolean) => `${its ? "its own repository's" : "the project's"}${u ? `, ${blankUser(u).slice(0, 120)}` : ""}`;
			throw refusal(`sb: the remote of app ${app.slice(0, 64)} of project ${project} changed between two opens of this server (${word(was, !mine)}, then ${word(url, mine)}); landed is not checked against a remote that moved`);
		}
		const first = this.remotes.get(mine ? `${project}/${app}` : project);
		if (first !== undefined && first !== url) throw refusal(`sb: the remote of ${of} changed between two opens of this server (${blankUser(first).slice(0, 120)}, then ${blankUser(url).slice(0, 120)}); landed is not checked against a remote that moved`);
		await this.withBase({ project, url, base, key: code, state: "landed", remote }, async (git, tip) => {
			try { await git("merge-base", "--is-ancestor", commit, tip); } catch { throw refusal(`sb: landed.commit ${commit.slice(0, 12)} is not on ${base} of ${remote}: a car has landed only when its commit is on the base's branch there`); }
		});
	}
	/**
	 * A car lands once (#15): `received` is refused for a head that git, run here, finds on the base's branch of the project's remote already. Nothing the book remembers is asked, so it holds after a restart, when the book no longer knows that the car landed, and
	 * for a head somebody pushed to the base by hand. The remote and the base are read now: the remote of the checkout of the integrator's workspace (where an open reads it), or of the app's own checkout inside it when the app is a repository of its own (a submodule of the
	 * project: its commits are on its own remote, and on the project's remote this check found none of them, so it let a landed car in; R0801-F004, 0.80.2), and the app's `integration.base` in that checkout's apps.json. The fetch is the one of
	 * `landed`, into a mirror of its own. When the checkout's remote cannot be read nothing is checked (`cars-received-unchecked` is logged, and the integrator's tool says so): an open reads the remote from the same checkout, so a train of such a project has no remote and
	 * cannot set `landed` either. When the remote is read but the app names no usable `integration.base`, `received` is refused (car-forward-F003; the boss's rule that a car is never landed twice wins), and so it is when git fails for any reason but reaching the remote. When
	 * `ls-remote` or the fetch fails because the remote cannot be reached or authenticated (the server's git has no credential helper, RR3-F002; repository not found counts), the car is received unchecked with that class as the reason (0.77.2). A head that is not in the base's history is the usual car. A car merged by squash or rebase has no head on the base and is not found here.
	 */
	private async unlanded(project: string, app: string, head: string, label: string, look: Look): Promise<{ unchecked?: string }> {
		const where = await this.baseOf(look, app), remote = remoteWord(where.own ? app : undefined);
		if ("unread" in where) {
			this.d.log?.("cars-received-unchecked", { project, car: label.slice(0, 40), reason: "unread" });
			return { unchecked: `the remote of ${where.own ? `app ${app.slice(0, 64)}'s own repository in ` : ""}the integrator's workspace checkout could not be read, so whether head ${head.slice(0, 12)} is on the base already was not checked` };
		}
		if ("refused" in where) {
			const word = `sb: car ${label} is not received: ${where.refused}, so whether its head ${head.slice(0, 12)} is on the base already cannot be checked. A car that is on the base is never received again: the boss sets integration.base of app ${app}`;
			this.d.log?.("cars-received-refused", { project, car: label.slice(0, 40), reason: word.slice(0, 200) });
			throw refusal(word);
		}
		const { url, base } = where;
		let on: boolean;
		try {
			on = await this.withBase({ project, url, base, key: "receipt", state: "received", remote }, async (git, tip) => {
				if (tip === head) return true;
				try { await git("cat-file", "-e", `${head}^{commit}`); } catch { return false; }
				try { await git("merge-base", "--is-ancestor", head, tip); return true; } catch (error) {
					if ((error as { code?: unknown }).code === 1) return false;
					throw refusal(`sb: git could not compare ${head.slice(0, 12)} with the tip of ${base}: ${firstLine(error)}`);
				}
			});
		} catch (error) {
			// The remote could not be reached or would not let the server in (its git has no credential helper, RR3-F002): the boss's 0.77.2 rule receives the car unchecked and says why.
			const reach = (error as { reach?: string }).reach;
			if (reach) {
				this.d.log?.("cars-received-unchecked", { project, car: label.slice(0, 40), reason: reach });
				return { unchecked: `the server could not reach ${remote}${hostOf(url) ? ` at ${hostOf(url)}` : ""} (${reach}: ${(error as Error).message.replace(/^sb: /, "").slice(0, 200)}), so whether head ${head.slice(0, 12)} is on ${base} already was not checked` };
			}
			const word = `sb: car ${label} is not received: whether its head ${head.slice(0, 12)} is on ${base} of ${remote} already could not be checked (${(error as Error).message.replace(/^sb: /, "").slice(0, 300)}). A car that is on the base is never received again, so the check has to run: try again`;
			this.d.log?.("cars-received-refused", { project, car: label.slice(0, 40), reason: word.slice(0, 200) });
			throw refusal(word);
		}
		if (on) throw refusal(landedWord(label, head, `is on ${base} of ${remote} already`));
		return {};
	}
	/**
	 * Where a car of `app` lands, read now and from nothing the book holds: the remote of the checkout of the session's workspace (its own folder when the workspace has none) and the app's `integration.base` in that checkout's apps.json. `own` says the app is a repository of its
	 * own there (`appRepos`, or a submodule with no checkout: `gitlink`): the remote is then that of the app's checkout, and never the project's. `unread` when the remote cannot be read, `refused` (why) when the remote is read and the base is not there or not usable.
	 */
	private async baseOf(look: Look, app: string): Promise<{ own: boolean } & ({ url: string; base: string } | { unread: true } | { refused: string })> {
		let checkout: string | undefined;
		try { checkout = await this.d.checkoutOf?.(look); } catch { checkout = undefined; }
		checkout ??= look.cwd;
		// A submodule with no checkout is still a repository of its own, with no remote to read (R0802-F002).
		const repos = checkout && isAbsolute(checkout) ? appRepos(checkout, app) : [], own = repos.length > 0 || (!!checkout && isAbsolute(checkout) && (await this.gitlink(checkout, app)));
		const url = own ? await this.ownRemote(repos) : await this.remoteOf(checkout);
		if (!checkout || !url) return { own, unread: true };
		const apps = readApps(checkout), entry = apps.ok ? apps.apps.find((a) => a.name === app) : undefined;
		if (!apps.ok) return { own, refused: "the apps.json of the integrator's workspace checkout cannot be read" };
		if (!entry) return { own, refused: `the apps.json of the integrator's workspace checkout names no app ${app}` };
		const base = isObject(entry.integration) ? entry.integration.base : undefined;
		if (typeof base !== "string" || !BASE_RE.test(base) || base.includes("..")) return { own, refused: `app ${app} names no usable integration.base in the apps.json of the integrator's workspace checkout` };
		return { own, url, base };
	}
	/**
	 * The base's branch of a remote, fetched for one check and removed after it: the steps the comment of `landed` gives, which the check at `received` shares. `answer` gets git in the mirror and the tip `ls-remote` read; the mirror is inspected once more after it
	 * answered. `key` names the mirror's one ref, and `state` the state the refusals speak of.
	 */
	private async withBase<T>(o: { project: string; url: string; base: string; key: string; state: "landed" | "received"; /** The remote in the refusals' words (`remoteWord`). */ remote: string }, answer: (git: (...args: string[]) => Promise<string>, tip: string) => Promise<T>): Promise<T> {
		const { project, url, base, key: code, state, remote } = o;
		let work: string | undefined, mirror = "", hosts = "";
		try {
			mkdirSync(this.d.dir, { recursive: true, mode: 0o700 });
			work = mkdtempSync(join(this.d.dir, "cars-mirror-"));
			mirror = join(work, "repo");
			mkdirSync(mirror, { mode: 0o700 });
			hosts = join(work, "known_hosts");
			writeFileSync(hosts, this.d.knownHosts ?? "", { flag: "wx", mode: 0o600 });
		} catch (error) {
			this.dropMirror(work);
			throw refusal(`sb: the server's mirror for project ${project} cannot be made: ${firstLine(error)}`);
		}
		const env = { GIT_SSH_COMMAND: sshCommand(hosts), GIT_ALLOW_PROTOCOL: "https:ssh" };
		const ref = `refs/heads/${base}`, mine = `refs/sb/base/${code}`;
		const tampered = (problems: string[]) => refusal(`sb: the mirror the server made for this check was written to by something else (${problems.slice(0, 4).join(", ")}); ${state} is not accepted from it. Check again`);
		try {
			// The tip, from no repository: git reads no repository configuration there.
			let listed: string;
			try { listed = await this.d.git(parse(this.d.dir).root, [...REMOTE_FLAGS, "ls-remote", "--exit-code", "--", url, ref], env); } catch (error) { const line = firstLine(error); throw unreached(`sb: git ls-remote of ${base} from ${remote} failed: ${line}`, line); }
			const tip = listed.split("\n").map((l) => l.split("\t")).find(([, name]) => name === ref)?.[0];
			if (!tip || !/^[0-9a-f]{40,64}$/.test(tip)) throw refusal(`sb: ${remote} lists no branch ${base}`);
			try { await this.d.git(mirror, ["init", "--bare", "-q", "--template=", "."]); } catch (error) { throw refusal(`sb: the server's mirror for project ${project} cannot be made: ${firstLine(error)}`); }
			const inMirror = (...args: string[]) => this.d.git(mirror, ["--git-dir", mirror, ...MIRROR_FLAGS, ...args], env);
			const fresh = inspectMirror(mirror, code, "init");
			if (fresh.problems.length) throw tampered(fresh.problems);
			try { await inMirror(...REMOTE_FLAGS, ...FETCH_FLAGS, "fetch", "--no-tags", "--no-recurse-submodules", "--", url, `+${ref}:${mine}`); } catch (error) {
				const line = firstLine(error);
				// A fetch that failed as unreachable may have been made to fail by a rewritten mirror (an `insteadOf` in its config): that is a tampered mirror, refused, not a remote out of reach (R0772-F001).
				if (reachClass(line)) { const moved = mirrorMoved(mirror, fresh.look); if (moved.length) throw tampered(moved); }
				throw unreached(`sb: git fetch of ${base} from ${remote} failed: ${line}`, line);
			}
			const fetched = inspectMirror(mirror, code, "fetch", fresh.look);
			if (fetched.problems.length) throw tampered(fetched.problems);
			const got = (await inMirror("rev-parse", "--verify", "-q", mine)).trim();
			if (got !== tip) throw refusal(`sb: the fetch brought ${got.slice(0, 12)} as the tip of ${base}, but ls-remote read ${tip.slice(0, 12)} (the branch moved between the two, or the fetch was served from another repository); ${state} is not accepted. Check again`);
			const out = await answer(inMirror, tip);
			const after = inspectMirror(mirror, code, "check", fetched.look);
			if (after.problems.length) throw tampered(after.problems);
			return out;
		} finally { this.dropMirror(work); }
	}
	/** Removes the mirror this server made. `rmSync` unlinks a symlink where the folder was, it never follows one out. */
	private dropMirror(mirror: string | undefined): void {
		if (!mirror) return;
		// A train writing into the folder while it goes can make the removal fail (ENOTEMPTY, EBUSY): a few tries with a short wait, then `cars-mirror-left` (RR3-F003).
		let last: unknown;
		for (let i = 0; i < 5; i++) {
			try { rmSync(mirror, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 }); return; } catch (error) { last = error; }
		}
		this.d.log?.("cars-mirror-left", { folder: mirror, error: (last as Error).message.slice(0, 200) });
	}
}

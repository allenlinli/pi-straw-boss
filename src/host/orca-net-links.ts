import { randomUUID } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { isAbsolute, join, sep } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { orcaContext, type OrcaInventory, type OrcaTerminal } from "./orca-cli.ts";

const identity = ({ handle, worktreeId, incarnationId }: OrcaTerminal) => ({ handle, worktreeId, incarnationId });
interface Labels { name?: string; role?: string }

// Only Maestro's leading literal assignments, never the pane title (can include a model), arguments,
// preamble or task. A different command shape gets no labels. Both fresh and resume use shellQuote.
function labels(command: string): Labels {
	if (command.length > 64 * 1024) return {};
	const assignment = /([A-Z_][A-Z_0-9]*)=(?:'((?:[^']|'\\'')*)'|\d*) /y;
	assignment.lastIndex = /^cd '(?:[^']|'\\'')*' && /.exec(command)?.[0].length ?? 0;
	const out: Labels = {};
	while (!command.startsWith("pi ", assignment.lastIndex) && command.slice(assignment.lastIndex) !== "pi") {
		const match = assignment.exec(command);
		if (!match) return {};
		if (match[1] !== "PI_SUBAGENT_NAME" && match[1] !== "PI_SUBAGENT_AGENT") continue;
		const value = match[2]?.replaceAll("'\\''", "'");
		if (!value || value.length > 64 || !/^[\p{L}\p{M}\p{N}_. '’-]+$/u.test(value) || !value.trim()) continue;
		out[match[1] === "PI_SUBAGENT_NAME" ? "name" : "role"] = value;
	}
	return out;
}

function profile(): string | undefined {
	try {
		const agent = getAgentDir();
		if (!isAbsolute(agent)) return;
		const path = realpathSync(agent), root = process.env.SB_TEST_ROOT;
		if (root ? !path.startsWith(realpathSync(root) + sep) : /\.test\.[cm]?[jt]s$/.test(process.argv[1] ?? "")) return;
		return path;
	} catch { return; }
}

// Never follow a redirected state or record directory, even for cleanup. The filename is independent
// of terminal, child and process identifiers; no owner ever reads or sweeps another owner's records.
function directory(agent: string, create: boolean): string {
	if (realpathSync(agent) !== agent) throw new Error("Orca profile moved");
	const state = join(agent, "straw-boss"), dir = join(state, "orca-net");
	for (const path of [state, dir]) {
		if (create) mkdirSync(path, { recursive: true, mode: 0o700 });
		const info = lstatSync(path);
		if (!info.isDirectory() || info.uid !== process.getuid?.() || (path === dir && (info.mode & 0o777) !== 0o700))
			throw new Error("Not a private Orca record directory");
	}
	return dir;
}

/** Display only. The existing Maestro inventory poll (~4.8s) renews a 30s lease; no new CLI calls.
 * Readers also check age and both live identities: a crash can leave a complete but expired file. */
export class OrcaNetLinks {
	readonly #agent = profile();
	readonly #name = `${randomUUID()}.json`;
	readonly #children = new Map<OrcaTerminal, Labels | undefined>(); // undefined until send confirms
	#parent?: OrcaTerminal;
	#expiry?: NodeJS.Timeout;
	#stopped = false;

	readonly stop = () => {
		this.#stopped = true;
		this.#children.clear();
		this.#remove();
	};

	begin(parent: OrcaTerminal, child: OrcaTerminal) {
		this.#parent = parent;
		if (!this.#stopped) this.#children.set(child, undefined);
		return (command?: string) => {
			if (!this.#children.has(child)) return; // invalidated during send
			if (command === undefined) return void this.#children.delete(child);
			this.#children.set(child, labels(command));
			this.#publish();
		};
	}

	forget(child: OrcaTerminal) {
		if (this.#children.delete(child)) this.#publish();
	}

	// A snapshot begun before another successful placement cannot prove that new split absent.
	observer() {
		const tracked = [...this.#children.keys()];
		return (list: OrcaInventory) => {
			if (!this.#children.size) return list;
			const present = (terminal: OrcaTerminal) => {
				try { return list.present(terminal); } catch { return false; }
			};
			if (!this.#parent || !present(this.#parent)) this.#children.clear();
			else for (const child of tracked) if (!present(child)) this.#children.delete(child);
			this.#publish();
			return list;
		};
	}

	#publish() {
		const context = orcaContext(), parent = this.#parent;
		if (!this.#agent || !parent || !context || !("handle" in context) || context.handle !== parent.handle || context.worktreeId !== parent.worktreeId || this.#agent !== profile()) return this.stop();
		const children = [...this.#children].flatMap(([child, fields]) => fields ? [{ ...identity(child), ...fields }] : []);
		if (!children.length) return this.#remove();
		try {
			const dir = directory(this.#agent, true), tmp = join(dir, `${randomUUID()}.tmp`);
			const record = { version: 1, pid: process.pid, updatedAt: Date.now(), parent: identity(parent), children };
			const fd = openSync(tmp, "wx", 0o600);
			try {
				try { writeFileSync(fd, JSON.stringify(record)); } finally { closeSync(fd); }
				renameSync(tmp, join(dir, this.#name));
			} catch (error) { unlinkSync(tmp); throw error; }
			if (!this.#expiry) process.once("exit", this.stop);
			clearTimeout(this.#expiry);
			this.#expiry = setTimeout(() => this.#remove(), 30_000);
			this.#expiry.unref();
		} catch { this.#remove(); } // A display failure cannot change the dispatch result.
	}

	#remove() {
		if (!this.#expiry || !this.#agent) return;
		clearTimeout(this.#expiry);
		this.#expiry = undefined;
		process.off("exit", this.stop);
		try { unlinkSync(join(directory(this.#agent, false), this.#name)); } catch { /* reader enforces expiry */ }
	}
}

// What a heavy command is (docs/specs/2026-12-05-load-gate.md §4.1): a test runner, a build, a type-check, or a browser automation run. Pure: `heavyOf` splits a shell command into its segments
// (`&&`, `||`, `;`, `|`, `&`, newlines and parentheses outside quotes), drops what only wraps a program (`VAR=value`, `env`, `time`, `nice`, `npx`, `pnpm exec`/`dlx`, `yarn dlx`, `bunx`, `uv run`), and
// matches each segment's program and subcommand against the table below. Watchers and dev servers are never heavy: a slot held for hours stops the rest. `capacity.heavy` in config.json adds or skips
// segments by regex, per machine. A runner behind a project script is a miss and runs ungated, as before.

export type HeavyClass = "test" | "build" | "browser";
export interface Heavy { class: HeavyClass; /** The program and its subcommand, for the board: `vitest`, `dotnet build`, `npm run test:one`. */ program: string }
/** `capacity.heavy` of config.json: regexes a segment (its words joined by one space) is matched against. */
export interface HeavyRules { add?: readonly string[]; skip?: readonly string[] }

const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*=/;
const SCRIPT_TEST = /^test/, SCRIPT_BUILD = /^(?:build|check|typecheck|type-check|lint)/;
const CHROME = new Set(["chromium", "chromium-browser", "chrome", "google-chrome", "google-chrome-stable"]);

/** The segments of a command, each as its words with the shell's quotes taken off. A `#` at the start of a word comments out the rest of its line. */
function segments(command: string): string[][] {
	const out: string[][] = [];
	let words: string[] = [], word = "", has = false, quote: string | undefined;
	const endWord = () => { if (has) words.push(word); word = ""; has = false; };
	const endSegment = () => { endWord(); if (words.length) out.push(words); words = []; };
	for (let i = 0; i < command.length; i++) {
		const c = command[i]!;
		if (quote) {
			if (c === quote) quote = undefined;
			else if (c === "\\" && quote === '"' && i + 1 < command.length) word += command[++i];
			else word += c;
			continue;
		}
		if (c === "'" || c === '"') (quote = c, has = true);
		else if (c === "\\") { if (i + 1 < command.length && command[++i] !== "\n") (word += command[i], has = true); }
		else if (c === "#" && !has) { while (i + 1 < command.length && command[i + 1] !== "\n") i++; }
		else if (c === "&" && (command[i - 1] === ">" || command[i + 1] === ">")) (word += c, has = true); // a redirect (2>&1, &>), not a separator
		else if ("\n;|&()".includes(c)) endSegment();
		else if (/\s/.test(c)) endWord();
		else (word += c, has = true);
	}
	endSegment();
	return out;
}

/** A program's name as the table knows it: the last part of a path, without a Windows extension. */
const nameOf = (word: string) => word.replace(/^.*[\\/]/, "").replace(/\.(?:exe|cmd|bat)$/i, "");
/** Drops leading flags; a flag in `valued` takes the next word too unless it carries `=`. */
const dropFlags = (w: string[], valued: readonly string[] = []) => {
	while (w[0]?.startsWith("-")) if (valued.includes(w.shift()!) && w.length) w.shift();
	return w;
};

/** The words of the program a segment runs, its wrappers dropped; nothing for a segment that runs nothing heavy by itself (`cd dir`). */
function core(segment: readonly string[]): string[] {
	const w = [...segment];
	for (;;) {
		while (w.length && (ASSIGN.test(w[0]!) || w[0] === "{" || w[0] === "}" || w[0] === "!")) w.shift();
		const head = nameOf(w[0] ?? "");
		if (head === "cd") return [];
		if (head === "env") (w.shift(), dropFlags(w, ["-u", "--unset", "-C", "--chdir", "-S", "--split-string"]));
		else if (head === "time") (w.shift(), dropFlags(w));
		else if (head === "nice") (w.shift(), dropFlags(w, ["-n", "--adjustment"]));
		else if (head === "npx" || head === "bunx") (w.shift(), dropFlags(w, ["-p", "--package", "-c", "--call"]));
		else if ((head === "pnpm" && (w[1] === "exec" || w[1] === "dlx")) || (head === "yarn" && w[1] === "dlx")) (w.splice(0, 2), dropFlags(w, ["--package", "-p"]));
		else if (head === "uv" && w[1] === "run") (w.splice(0, 2), dropFlags(w, ["--with", "--python", "-p", "--project", "--directory", "--package", "--extra", "--group", "--env-file"]));
		else return w;
	}
}

const found = (cls: HeavyClass, program: string): Heavy => ({ class: cls, program });
/** A package script's class: `test*`, then `build*`, `check*`, `typecheck*`, `lint*`; a watcher script (`test:watch`) is none, and a dev server's (`dev`, `start`) matches nothing. */
const scriptOf = (tool: string, script: string | undefined, via: string): Heavy | undefined =>
	!script || /watch/.test(script) ? undefined : SCRIPT_TEST.test(script) ? found("test", `${tool} ${via}${script}`) : SCRIPT_BUILD.test(script) ? found("build", `${tool} ${via}${script}`) : undefined;

/** One segment's program against the table. */
function match(words: readonly string[]): Heavy | undefined {
	const [first, ...rest] = words;
	if (!first) return undefined;
	const prog = nameOf(first), has = (...flags: string[]) => rest.some((r) => flags.includes(r));
	if (has("--version", "--help") || rest.some((r) => /^--watch(?:All|-all)?(?:=|$)/.test(r))) return undefined;
	const goals = rest.filter((r) => !r.startsWith("-")), goal = (...names: string[]) => goals.some((g) => names.some((n) => g === n || g.endsWith(`:${n}`)));
	switch (prog) {
		case "vitest": return rest[0] === "watch" || rest[0] === "dev" || has("-w") ? undefined : found("test", "vitest");
		case "mocha": return has("-w") ? undefined : found("test", "mocha");
		case "jest": case "pytest": return found("test", prog);
		case "playwright": return rest[0] === "test" ? found("test", "playwright test") : rest[0] && !rest[0].startsWith("-") ? found("browser", `playwright ${rest[0]}`) : undefined;
		case "go": case "cargo": return rest[0] === "test" ? found("test", `${prog} test`) : rest[0] === "build" ? found("build", `${prog} build`) : undefined;
		case "dotnet": return rest[0] === "test" ? found("test", "dotnet test") : rest[0] === "build" || rest[0] === "publish" ? found("build", `dotnet ${rest[0]}`) : undefined;
		case "mvn": case "mvnw": return goal("test", "verify") ? found("test", `mvn ${goals.find((g) => /test|verify/.test(g))}`) : goal("package", "install") ? found("build", "mvn package") : undefined;
		case "gradle": case "gradlew": return goal("test", "check") ? found("test", `gradle ${goals[0]}`) : goal("build", "assemble") ? found("build", "gradle build") : undefined;
		case "node": return has("--test") ? found("test", "node --test") : undefined;
		case "tsc": case "vue-tsc": return has("-v", "-h", "-w") ? undefined : found("build", prog);
		case "make": case "gmake": return found("build", "make");
		case "docker": return rest[0] === "build" || (rest[0] === "buildx" && rest[1] === "build") ? found("build", "docker build") : rest[0] === "compose" && goals.includes("build") ? found("build", "docker compose build") : undefined;
		case "docker-compose": return goals.includes("build") ? found("build", "docker compose build") : undefined;
		case "next": case "vite": return rest[0] === "build" ? found("build", `${prog} build`) : undefined;
		case "npm": {
			const w = dropFlags([...rest], ["--prefix", "-C", "-w", "--workspace"]);
			return w[0] === "run" || w[0] === "run-script" ? scriptOf("npm", w[1], "run ") : w[0] === "test" || w[0] === "t" || w[0] === "tst" ? found("test", "npm test") : undefined;
		}
		case "pnpm": case "yarn": case "bun": {
			const w = dropFlags([...rest], ["--filter", "-F", "--dir", "-C", "--cwd", "-w", "--workspace"]);
			if (prog === "bun" && w[0] === "test") return found("test", "bun test");
			return w[0] === "run" ? scriptOf(prog, w[1], "run ") : scriptOf(prog, w[0], "");
		}
		default: return CHROME.has(prog) && rest.some((r) => r.startsWith("--headless")) ? found("browser", prog) : undefined;
	}
}

const compile = (list: readonly string[] | undefined) => (list ?? []).slice(0, 50).flatMap((source) => {
	try { return typeof source === "string" && source.length <= 500 ? [new RegExp(source)] : []; } catch { return []; } // a regex that does not compile is left out
});

/** Whether `command` runs something heavy, and what: its first heavy segment. A segment `rules.skip` matches is not heavy; one `rules.add` matches is a build unless the table says more. */
export function heavyOf(command: string, rules: HeavyRules = {}): Heavy | undefined {
	const add = compile(rules.add), skip = compile(rules.skip);
	for (const words of segments(command)) {
		const text = words.join(" ");
		if (skip.some((r) => r.test(text))) continue;
		const hit = match(core(words)) ?? (add.some((r) => r.test(text)) ? found("build", words.slice(0, 2).join(" ").slice(0, 40)) : undefined);
		if (hit) return hit;
	}
	return undefined;
}

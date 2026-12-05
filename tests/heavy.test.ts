import assert from "node:assert/strict";
import { test } from "node:test";
import { heavyOf } from "../src/heavy.ts";

// Heavy commands (docs/specs/2026-12-05-load-gate.md §4.1): `heavyOf` reads a shell command, segment by segment, with the usual prefixes unwrapped, and says whether it runs a test runner, a build, or a
// browser automation run. The table is generic: the apps here are `api` and `web`.

const classOf = (command: string, rules?: Parameters<typeof heavyOf>[1]) => heavyOf(command, rules)?.class;

test("the table: test runners, builds and browser runs, with their subcommands", () => {
	const table: [string, "test" | "build" | "browser"][] = [
		["vitest run", "test"], ["jest", "test"], ["mocha test/", "test"], ["pytest -q", "test"], ["playwright test e2e", "test"], ["go test ./...", "test"], ["cargo test", "test"], ["dotnet test api.sln", "test"],
		["mvn verify", "test"], ["mvn -q clean test", "test"], ["gradle check", "test"], ["./gradlew test", "test"], ["node --test tests/", "test"],
		["npm test", "test"], ["npm run test:one -- tests/x.test.ts", "test"], ["pnpm test", "test"], ["pnpm run test:unit", "test"], ["yarn test", "test"], ["yarn run test", "test"], ["bun test", "test"], ["bun run test:e2e", "test"],
		["tsc -p web", "build"], ["vue-tsc --noEmit", "build"], ["dotnet build api.sln", "build"], ["dotnet publish -c Release", "build"], ["cargo build --release", "build"], ["go build ./...", "build"], ["mvn package", "build"],
		["gradle build", "build"], ["make", "build"], ["make -j4 all", "build"], ["docker build -t api .", "build"], ["docker compose build web", "build"], ["next build", "build"], ["vite build", "build"],
		["npm run build", "build"], ["npm run build:web", "build"], ["pnpm run check", "build"], ["npm run typecheck", "build"], ["yarn run lint:fix", "build"], ["pnpm build", "build"],
		["playwright screenshot https://example.test shot.png", "browser"], ["google-chrome --headless --dump-dom https://example.test", "browser"], ["chromium --headless=new https://example.test", "browser"],
	];
	for (const [command, expected] of table) assert.equal(classOf(command), expected, command);
});

test("prefixes are unwrapped: VAR=value, cd, env, time, nice, npx, pnpm exec and dlx, yarn dlx, bunx, uv run", () => {
	for (const command of ["CI=1 vitest run", "env CI=1 vitest run", "time vitest run", "nice -n 10 vitest run", "nice vitest run", "npx vitest run", "npx -y vitest run", "pnpm exec vitest", "pnpm dlx vitest", "yarn dlx vitest", "bunx vitest", "uv run pytest", "env -i PATH=/usr/bin time nice -n 5 npx vitest", "./node_modules/.bin/vitest run"]) {
		assert.equal(classOf(command), "test", command);
	}
	assert.equal(heavyOf("npx vitest run src")?.program, "vitest");
	assert.equal(heavyOf("CI=1 dotnet build api.sln")?.program, "dotnet build");
	assert.equal(heavyOf("npm run test:one -- tests/a.test.ts")?.program, "npm run test:one");
	assert.equal(heavyOf("uv run pytest -q")?.program, "pytest");
});

test("every segment counts: &&, ||, ;, |, newlines; a quoted separator is not one, and a comment is not a command", () => {
	assert.equal(classOf("cd web && npm test"), "test");
	assert.equal(classOf("git pull; cargo build"), "build");
	assert.equal(classOf("git fetch || make"), "build");
	assert.equal(classOf("npm test 2>&1 | tail -n 20"), "test");
	assert.equal(classOf("echo start\ngo test ./..."), "test");
	assert.equal(classOf("(cd api && dotnet test)"), "test");
	assert.equal(classOf("vitest run > out.txt 2>&1"), "test");
	assert.equal(classOf(`echo "a; vitest run"`), undefined, "inside quotes");
	assert.equal(classOf("echo 'npm test && make'"), undefined);
	assert.equal(classOf("# npm test\nls"), undefined, "a comment");
	assert.equal(classOf("cd web"), undefined);
});

test("not heavy: version and help reads, watchers and dev servers, plain browsers, agent-browser, everyday commands", () => {
	for (const command of [
		"tsc --version", "tsc -v", "vue-tsc --help", "npx vitest --version", "jest --help", "ls -la", "git status", "echo vitest", "cat jest.config.js", "grep -r vitest src",
		"vitest --watch", "vitest watch", "vitest dev", "jest --watch", "jest --watchAll", "tsc -w", "tsc --watch -p web", "npm test -- --watch", "npm run test:watch", "next dev", "vite", "vite --port 5173", "storybook dev", "npm run dev",
		"google-chrome https://example.test", "agent-browser open https://example.test", "agent-browser snapshot", "playwright --version", "npm install", "pnpm install", "docker ps", "go vet ./...",
	]) assert.equal(classOf(command), undefined, command);
});

test("capacity.heavy add and skip extend or trim the table per machine; a regex that does not compile is left out", () => {
	assert.equal(classOf("./run-tests.sh unit"), undefined, "a project script is a miss");
	assert.equal(classOf("./run-tests.sh unit", { add: ["^\\./run-tests\\.sh"] }), "build", "added: a build unless the table says more");
	assert.equal(classOf("git pull && ./run-tests.sh", { add: ["^\\./run-tests\\.sh"] }), "build", "per segment");
	assert.equal(classOf("make docs", { skip: ["^make docs"] }), undefined);
	assert.equal(classOf("make", { skip: ["^make docs"] }), "build", "the rest of the table stays");
	assert.equal(classOf("make docs && npm test", { skip: ["^make docs"] }), "test", "a skip trims only its own segment");
	assert.equal(classOf("ls", { add: ["("], skip: ["["] }), undefined);
	assert.equal(classOf("npm test", { add: ["("], skip: ["["] }), "test");
});

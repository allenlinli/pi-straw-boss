import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { accessSync, constants, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { userInfo } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { sshCommand } from "../src/server/carbook.ts";
import { carWorld } from "./train-car-rig.ts";

const sshd = ["/usr/sbin/sshd", "/usr/bin/sshd", "/run/current-system/sw/bin/sshd"].find((path) => {
	try { accessSync(path, constants.X_OK); return true; } catch { return false; }
});

// Actual OpenSSH on a loopback-only socket, with generated keys and a private test agent.
// The client requests no session or remote command, so the login shell and its startup files are not executed.
test("real SSH proof uses its host pin and only the selected agent identity on a nondefault port", { skip: sshd ? false : "OpenSSH server is not installed", timeout: 30_000 }, async (t) => {
	const w = carWorld(), username = userInfo().username;
	const key = (name: string) => {
		const path = join(w.root, name);
		execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", path]);
		const publicPath = `${path}.pub`;
		return { path, publicPath, text: readFileSync(publicPath, "utf8").trim().split(/\s+/).slice(0, 2).join(" ") };
	};
	const host = key("host"), otherHost = key("other-host"), client = key("client"), otherClient = key("other-client");
	const selected = join(w.root, "selected.pub"), auth = join(w.root, "authorized"), config = join(w.root, "sshd.conf"), socket = join(w.root, "agent.sock");
	writeFileSync(selected, `${client.text}\n`);
	writeFileSync(auth, `${client.text}\n${otherClient.text}\n`);
	writeFileSync(config, [
		`HostKey ${host.path}`, `AuthorizedKeysFile ${auth}`, `AllowUsers ${username}`, "StrictModes no", "UsePAM no", "PermitRootLogin prohibit-password", "PubkeyAuthentication yes", "PasswordAuthentication no", "KbdInteractiveAuthentication no", "PermitUserRC no", "PermitUserEnvironment no", "ForceCommand internal-sftp", "LogLevel ERROR", "",
	].join("\n"));
	const ready = spawnSync(sshd!, ["-t", "-f", config], { encoding: "utf8" });
	if (ready.status !== 0 && /privilege separation directory|must be root/i.test(ready.stderr ?? "")) {
		w.done();
		t.skip("the local OpenSSH server lacks its system runtime prerequisites");
		return;
	}
	assert.equal(ready.status, 0, ready.stderr);
	const children = new Set<ChildProcess>(), stderr: string[] = [];
	const server = createServer((stream) => {
		stream.pause();
		const child = spawn(sshd!, ["-i", "-e", "-f", config], { stdio: [stream, stream, "pipe"] });
		children.add(child);
		child.stderr.on("data", (bytes: Buffer) => stderr.push(bytes.toString()));
		child.once("exit", () => { children.delete(child); stream.destroy(); });
	});
	let agent: ChildProcess | undefined;
	t.after(async () => {
		const stopped = (p: ChildProcess) => p.exitCode !== null || p.signalCode !== null ? Promise.resolve() : new Promise<void>((ok) => { p.once("exit", () => ok()); p.kill(); });
		await Promise.all([...children, ...(agent ? [agent] : [])].map(stopped));
		if (server.listening) await new Promise<void>((ok) => server.close(() => ok()));
		w.done();
	});
	server.listen(0, "127.0.0.1");
	await once(server, "listening", { signal: AbortSignal.timeout(5000) });
	const addr = server.address();
	assert.ok(addr && typeof addr !== "string");
	const known = join(w.root, "known"), wrong = join(w.root, "wrong");
	writeFileSync(known, `[127.0.0.1]:${addr.port} ${host.text}\n`);
	writeFileSync(wrong, `[127.0.0.1]:${addr.port} ${otherHost.text}\n`);
	const started = spawn("ssh-agent", ["-D", "-a", socket], { stdio: ["ignore", "pipe", "pipe"] });
	agent = started;
	await once(started.stdout, "data", { signal: AbortSignal.timeout(5000) });
	const env = { ...process.env, SSH_AUTH_SOCK: socket };
	const add = (path: string) => execFileSync("ssh-add", [path], { env, stdio: "ignore" });
	add(otherClient.path);
	const prove = (pin: string) => new Promise<string>((resolve, reject) => {
		const proc = spawn("/bin/sh", ["-c", `exec ${sshCommand(pin, selected)} -p "$1" -o ConnectTimeout=5 -v -N -- "$2"`, "ssh-fixture", String(addr.port), `${username}@127.0.0.1`], { env: { ...env, LC_ALL: "C" }, stdio: ["ignore", "ignore", "pipe"] });
		let output = "", accepted = false;
		const timer = setTimeout(() => proc.kill(), 8000);
		proc.stderr.on("data", (bytes: Buffer) => {
			output += bytes.toString();
			if (!accepted && /Authenticated to .* using "publickey"/.test(output)) { accepted = true; proc.kill(); }
		});
		proc.on("error", (error) => { clearTimeout(timer); reject(error); });
		proc.on("close", () => { clearTimeout(timer); if (accepted) resolve(output); else reject(new Error(output)); });
	});
	await assert.rejects(prove(known), /Permission denied \(publickey/, "another authorized agent identity is not selected");
	add(client.path);
	try {
		assert.match(await prove(known), /Authenticated to 127\.0\.0\.1 .* using "publickey"/);
	} catch (error) {
		throw new Error(`expected authenticated SSH read: ${(error as Error).message} ${stderr.join("")}`, { cause: error });
	}
	await assert.rejects(prove(wrong), /Host key verification failed/, "a mismatched host key is not accepted");
});

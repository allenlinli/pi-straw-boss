import { execFileExe } from "./exe.mjs";
import { system32, system32Path } from "./winpath.ts";

/** The command that opens a URL: on Windows `cmd` by absolute path, run from System32 (a bare name is looked for in the current folder first). */
export const browserCommand = (url: string, platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): [string, string[], { cwd?: string }] =>
	platform === "darwin" ? ["open", [url], {}] : platform === "win32" ? [system32Path("cmd.exe", env), ["/c", "start", "", url], { cwd: system32(env) }] : ["xdg-open", [url], {}];
/** Opens the default browser; rejects when the platform command fails, so the caller can show the URL instead. */
export const openBrowser = (url: string) =>
	new Promise<void>((done, fail) => {
		const [cmd, args, options] = browserCommand(url);
		execFileExe(cmd, args, options, (error) => (error ? fail(error) : done()));
	});

import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Report the installed release without importing Maestro.
export interface MaestroPin { version?: string; root?: string; error?: string }

const read = (file: string) => {
	try {
		return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
	} catch {
		return undefined;
	}
};

export function maestroPin(sbRoot = fileURLToPath(new URL("../../", import.meta.url))): MaestroPin {
	let root: string;
	try {
		root = dirname(createRequire(join(sbRoot, "package.json")).resolve("@weihung1017/maestro/package.json"));
	} catch (error) {
		return { error: `@weihung1017/maestro does not resolve from ${sbRoot}: ${(error as Error).message.split("\n")[0]}` };
	}
	const version = read(join(root, "package.json"))?.version as string | undefined;
	return version ? { version, root } : { root, error: "no installed version" };
}

export const pinText = (p: MaestroPin) => (p.root ? `Maestro ${p.version ?? "?"} (${p.root})${p.error ? `: ${p.error}` : ""}` : `Maestro: ${p.error}`);

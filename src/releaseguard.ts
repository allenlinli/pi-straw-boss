import { basename } from "node:path";
import { lex } from "./procs/guard.ts";
import { isManifest } from "./server/towergate.ts";
import { trainFromRequest } from "./trainrole.ts";

// Guard direct deploy calls (including shell wrappers), not mentions in a status report.
// Like the worktree guard this catches accidents, not arbitrary programs or shell expansion.
function production(command: string, depth = 0): boolean {
	let words: string[] = [];
	for (const token of [...lex(command), { op: "" }]) {
		if ("word" in token) { words.push(token.word); continue; }
		const args = words;
		words = [];
		if (["echo", "printf", "rg", "grep"].includes(basename(args[0] ?? ""))) continue;
		for (let i = 0; i < args.length; i++) {
			const tool = basename(args[i]!);
			if (depth < 3 && /^(?:bash|sh|zsh|dash|eval)$/.test(tool)) {
				const at = tool === "eval" ? i : args.findIndex((v, j) => j > i && /^-[a-z]*c$/i.test(v));
				if (at >= i && production(args[at + 1] ?? "", depth + 1)) return true;
			}
			if (tool === "mpi") {
				if (args.slice(i + 1).includes("--help")) break;
				if (args[i + 1] === "release" && args[i + 2] === "deploy") {
					// A variable or an absent lane is not proof that this is staging.
					const lanes = args.flatMap((a, j) => a === "--lane" ? [args[j + 1]] : a.startsWith("--lane=") ? [a.slice(7)] : []);
					if (lanes.length !== 1 || lanes[0] !== "staging") return true;
				}
				if (args[i + 1] !== "deploy" && !(args[i + 1] === "batch" && args[i + 2] === "deploy")) continue;
			} else if (tool !== "deploy.sh" && tool !== "batch-deploy-apps.sh" && tool !== "deploy") continue;
			if (args.slice(i + 1).some(arg => /(?:^|[=:-]|^-e)prod(?:uction)?$/i.test(arg))) return true;
		}
	}
	return false;
}

/** Train todos (including ledger guards and imports) already require integrator in trainguard.ts. */
export function releaseRefusal(duty: string, name: string, input: Record<string, unknown>) {
	if (duty === "releaser") {
		const text = name === "call_tower" && typeof input.message === "string" && input.message;
		if (name === "train_car" || (text && (isManifest(text) || !("refusal" in trainFromRequest(text)))))
			return "sb: the releaser cannot depart trains or set car fates. Ask the integrator with call_peer.";
	}
	if (duty === "integrator" && (name === "bash" || name === "MonitorCreate" || name === "robot_hand") && typeof input.command === "string" && production(input.command))
		return "sb: the integrator cannot deploy to production. Send the verified landing to the project releaser; approval is separate.";
	return undefined;
}

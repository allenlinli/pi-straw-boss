import { dirname, join } from "node:path";
import { boardPath, readBoard, readJsonFile, type Board, type BoardStep } from "../train/board.ts";
import { isObject, isoTime, readbackVersion, validateStep } from "../train/spec.ts";
import { specHash, stepFile } from "../trainboard.ts";
import { refusal } from "./carcontext.ts";
import { MAX_SPEC_BYTES, readGate } from "./traingate.ts";

/** The current todo, the command frozen for MonitorCreate and the wrapper's last outcome must agree. No version is inferred from a name, message or log. */
function verified(stateDir: string, board: Board, step: BoardStep, version: string): boolean {
	if (step.kind !== "deploy-verify" || step.status !== "completed" || step.outcome !== "passed" || !step.proof) return false;
	const { project, code: train, app, round } = board;
	const file = stepFile(stateDir, project, train, step.id), read = readJsonFile(file, MAX_SPEC_BYTES);
	if (!read.ok || !isObject(read.value) || validateStep(read.value, { status: "in_progress", expect: { project, train, app, round } }).length) return false;
	const sb = read.value, spec = sb.spec;
	if (sb.kind !== step.kind || !isObject(spec) || !isObject(spec.holds) || spec.holds.target !== step.holds?.target || readbackVersion(spec) !== version || specHash(sb) !== step.proof) return false;
	const gate = readGate(join(dirname(file), `gate-${step.id}.json`));
	return !!gate && gate.project === project && gate.app === app && gate.train === train && gate.kind === step.kind && gate.step === step.id && gate.spec === step.proof &&
		gate.state === "passed" && gate.exit === 0 && isoTime(gate.updated) && isoTime(gate.since) && Date.parse(board.writer.started) <= Date.parse(gate.since) &&
		Date.parse(gate.since) <= Date.parse(gate.updated) && Date.parse(gate.updated) <= Date.parse(board.updated);
}

/** Last synchronous check before addState. The open supplies the targets and writer, not the caller or the board. */
export function checkDeployment(stateDir: string, project: string, code: string, app: string, session: string | undefined, targets: string[], version: unknown): void {
	if (version !== undefined && (typeof version !== "string" || !/^[a-z0-9][a-z0-9._+-]*$/i.test(version) || /^(none|null|unknown|n-a|na|no-release|merge-only|skipped|pending|latest)$/i.test(version)))
		throw refusal("sb: landed.version must be the shipped version; for no release and no required targets omit version and give reason");
	if (!targets.length) return;
	if (typeof version !== "string") throw refusal(`sb: landed needs version: train ${code} has required targets ${targets.join(", ")}`);
	const read = readBoard(boardPath(stateDir, project, code));
	if (!read.ok || read.board.app !== app || read.board.writer.session !== session || read.board.steps.some(s => s.round > read.board.round))
		throw refusal(`sb: missing current deploy-verify board for train ${code} (${app}): ${targets.join(", ")}`);
	const board = read.board;
	const actions = board.steps.filter(s => s.round === board.round && ["deploy", "deploy-verify", "rollback"].includes(s.kind)).sort((a, b) => b.id - a.id);
	for (const target of targets) {
		const relevant = actions.filter(s => !s.holds?.target || s.holds.target === target);
		const latest = relevant[0];
		if (!latest || relevant.some(s => s.status !== "completed") || !verified(stateDir, board, latest, version))
			throw refusal(`sb: train ${code} round ${board.round} needs a passed deploy-verify for ${target} at ${version} after its last deploy or rollback; use holds.target, spec.on {target, version}, run with verify and expect`);
	}
}

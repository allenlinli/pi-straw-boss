import { manifestBlocks, parseSlip, type ParsedSlip } from "./accept.ts";
import { isName, isObject, SHA_RE } from "./spec.ts";

/** Frozen at open. A late receipt adds its own row; a return/drop marks just that row null. Landing a car never reduces the proof owed for its train. */
export interface TrainDeployment { app: string; enabled: boolean; auto: string[]; cars: Record<string, string[] | null> }
export interface DeploymentReceipt { head: string; slip?: string }
interface Refusal { refusal: string }
const refuse = (message: string): Refusal => ({ refusal: `sb: ${message}` });
const unique = (names: string[]) => [...new Set(names)].sort();
export const requiredTargets = (plan: TrainDeployment) => unique([...plan.auto, ...Object.values(plan.cars).flatMap(names => names ?? [])]);

/** Read only the field, never target names elsewhere in the brief. Accept inline lists and maps, and indented list/map rows. */
function field(header: string, key: string): string | undefined | Refusal {
	const lines = header.split(/\r?\n/), re = new RegExp(`^([ \\t]*)["']?${key}["']?[ \\t]*[:=][ \\t]*(.*)$`, "i");
	let found: string | undefined;
	for (const [i, line] of lines.entries()) {
		const match = re.exec(line);
		if (!match) continue;
		if (found !== undefined) return refuse(`the manifest gives ${key} twice`);
		found = match[2]!.trim();
		if (!found) {
			const rows: string[] = [];
			for (const row of lines.slice(i + 1)) {
				if (!row.trim() || (row.search(/\S/) <= match[1]!.length && !/^\s*-\s+/.test(row))) break;
				rows.push(row.trim().replace(/^-\s+/, ""));
			}
			found = rows.join(",");
		}
	}
	return found;
}

/** An annotation reports a mode, never sets it. The default for an unlisted target is strict. */
function names(raw: string, where: string, auto?: readonly string[]): string[] | Refusal {
	const bad = () => refuse(`${where}: use target names (comma-separated or a list), or none alone; got ${JSON.stringify(raw.slice(0, 150))}`);
	if (/^none$/i.test(raw)) return [];
	const container = raw.startsWith("[") && raw.endsWith("]") || raw.startsWith("{") && raw.endsWith("}");
	const body = container ? raw.slice(1, -1).trim() : raw;
	if (!body) return container && auto ? [] : bad();
	const out: string[] = [];
	for (const item of body.split(/[,，]/)) {
		const match = /^(["']?)([A-Za-z0-9._-]+)\1(?:\s*\((auto|strict)\)|\s*[:=]\s*["']?(auto|strict)["']?)?$/.exec(item.trim());
		if (!match || !isName(match[2]) || /^none$/i.test(match[2])) return bad();
		const name = match[2], mode = match[3] ?? match[4];
		if (mode && auto && mode !== (auto.includes(name) ? "auto" : "strict")) return refuse(`${where}: ${name} is not ${mode} in the app's settings`);
		out.push(name);
	}
	return unique(out);
}

/** A name in auth is necessary, not an approval: the integrator still checks the quoted words and the sender's grants. */
function strictRefusal(slips: ParsedSlip[], plan: TrainDeployment): Refusal | undefined {
	const strict = requiredTargets(plan).filter(name => !plan.auto.includes(name));
	for (const slip of slips) {
		const words = new Set<string>((slip.fields.auth ?? "").match(/[A-Za-z0-9._-]+/g));
		const missing = strict.filter(name => !words.has(name));
		if (missing.length) return refuse(`car ${slip.tickets[0]}: auth must name every strict target of the train; missing ${missing.join(", ")}`);
	}
	return undefined;
}

function requested(slip: ParsedSlip): string[] | Refusal {
	return names(slip.fields.deploy ?? "", `car ${slip.tickets[0]} deploy`);
}

/** Only a real receipt for an open train can extend its plan. Recheck the strict targets against all remaining riders, not just the joining car. */
export function withReceipt(plan: TrainDeployment, head: string, text: string | undefined, receipt: (head: string) => string | undefined): TrainDeployment | Refusal {
	const slip = parseSlip(text ?? ""), targets = requested(slip);
	if (!Array.isArray(targets)) return targets;
	if (slip.fields.car !== plan.app || slip.fields.head !== head) return refuse(`the receipt of ${head.slice(0, 12)} does not match this train`);
	if (!plan.enabled && targets.length) return refuse(`car ${slip.tickets[0]} asks a merge-only train to deploy ${targets.join(", ")}`);
	const prior = plan.cars[head];
	if (prior === null || (prior && prior.join() !== targets.join())) return refuse(`car ${slip.tickets[0]}: deploy differs from the receipt this train opened with`);
	const next = { ...plan, cars: { ...plan.cars, [head]: targets } };
	const riders = [slip];
	if (targets.some(name => !plan.auto.includes(name) && !requiredTargets(plan).includes(name))) {
		for (const [other, active] of Object.entries(plan.cars)) {
			if (!active || other === head) continue;
			const block = receipt(other);
			if (!block) return refuse(`cannot check auth of ${other.slice(0, 12)} for a new strict target: no receipt`);
			riders.push(parseSlip(block));
		}
	}
	return strictRefusal(riders, next) ?? next;
}

/** Check the integrator's completed manifest and independently the server's open. The header is a declaration, never the source of the required set. */
export function departureTargets(request: string, app: string | undefined, integration: Record<string, unknown> | undefined, receipts: DeploymentReceipt[] = []): { deployment?: TrainDeployment } | Refusal {
	const { header, blocks } = manifestBlocks(request), slips = blocks.map(parseSlip), configured = integration?.targets;
	if (configured !== undefined && !isObject(configured)) return refuse(`app ${app}: integration.targets must be a map`);
	const auto = Object.entries(configured ?? {}).filter(([, v]) => (isObject(v) ? v.mode : v) === "auto").map(([name]) => name).sort();
	if (auto.some(name => !isName(name) || /^none$/i.test(name))) return refuse(`app ${app}: invalid auto target name`);
	const stages = field(header, "stages"), targets = field(header, "targets");
	if (typeof targets === "object") return targets;
	if (typeof stages === "object") return stages;
	const declaresDeploy = stages === undefined || stages.split(/[^\w.-]+/).includes("deploy");
	const enabled = Array.isArray(integration?.stages) ? integration.stages.includes("deploy") : integration ? auto.length > 0 : declaresDeploy;
	const plan: TrainDeployment = { app: app ?? "", enabled, auto, cars: {} };
	for (const slip of slips) {
		const head = slip.fields.head;
		if (!head || !SHA_RE.test(head)) continue;
		if (app && slip.fields.car !== app) return refuse(`car ${slip.tickets[0]} names app ${slip.fields.car}, not ${app}`);
		if (slip.entries.filter(e => e.key === "deploy").length > 1) return refuse(`car ${slip.tickets[0]} gives deploy twice`);
		if (head in plan.cars) return refuse(`the manifest lists car ${head.slice(0, 12)} twice`);
		const legacy = !integration?.stages && !auto.length && targets === undefined && slip.fields.deploy === undefined;
		const list = legacy ? [] : requested(slip);
		if (!Array.isArray(list)) return list;
		plan.cars[head] = list;
	}
	for (const { head, slip } of receipts) {
		const held = parseSlip(slip ?? ""), list = requested(held);
		if (!Array.isArray(list)) return list;
		if (held.fields.car !== app || held.fields.head !== head || plan.cars[head]?.join() !== list.join()) return refuse(`the manifest must include the receipt of ${head.slice(0, 12)} with deploy: ${list.join(", ") || "none"}`);
		slips.push(held);
	}
	const required = requiredTargets(plan), listed = targets === undefined ? [] : names(targets, "manifest targets", auto);
	if (!Array.isArray(listed)) return listed;
	const missing = required.filter(name => !listed.includes(name)), extra = listed.filter(name => !required.includes(name));
	if (missing.length) return refuse(`manifest targets missing ${missing.join(", ")}: list every auto and slip target; the train cannot delegate deployment`);
	if (extra.length) return refuse(`manifest targets include ${extra.join(", ")} outside the auto and slip targets`);
	if (required.length) {
		if (!enabled) return refuse(`app ${app} is merge-only; cannot deploy ${required.join(", ")}`);
		if (!declaresDeploy) return refuse("manifest stages must include deploy for the required targets");
		if (/\b(?:coordinator|coord)\b.*\bdeploy\w*\b|\bdeploy\w*\b.*\b(?:coordinator|coord)\b|(?:協調員|協調者|協調台).*部署/i.test(header)) return refuse("the train cannot delegate deployment to a coordinator");
		const bad = strictRefusal(slips, plan);
		if (bad) return bad;
	}
	return app && (integration?.stages !== undefined || targets !== undefined || required.length || slips.some(s => s.fields.deploy !== undefined)) ? { deployment: plan } : {};
}

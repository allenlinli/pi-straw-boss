import { Type } from "typebox";
import { mainFacts, openTarget } from "./host/main-facts.ts";
import { prepareMain } from "./host/main-model.ts";
import { MAIN_WAIT_MS } from "./openlimits.ts";
import { TRUST_MAX_MS } from "./trust/wait.ts";
import type { Reach } from "./reach.ts";
import type { Kit } from "./state.ts";
import { checkRepos } from "./topic.ts";
import type { createWard } from "./wardtool.ts";

/** A tower has its own definition. A joined main registers this one the first time it leads. */
export function leadTool({ pi, cfg, s, guiDir, me, role }: Kit, d: { owned: ReturnType<typeof createWard>["owned"]; read: Reach["read"]; remote(): boolean }) {
	const name = "boss_open_main";
	const holds = () => role() === "main" && s.duty === "standing" && s.lead && !s.saved.successor && !s.closing && !s.remoteOrigin && !d.remote();
	let registered = false;
	pi.on("before_agent_start", () => {
		if (s.isTower) return;
		if (!registered && holds()) {
			pi.registerTool({
				name, label: name, defaultActive: false,
				description: "As project lead open a coordinator for request or a dispatched pool item you hold. project: absolute checkout root; topic repos: absolute directories here. On a grant repeat this call.",
				parameters: Type.Object({
					request: Type.Optional(Type.String()), pool: Type.Optional(Type.String()), project: Type.Optional(Type.String()), label: Type.Optional(Type.String()),
					topic: Type.Optional(Type.Object({ name: Type.Optional(Type.String()), scope: Type.Optional(Type.String()), repos: Type.Optional(Type.Array(Type.String())) })),
					model: Type.Optional(Type.String()), thinking: Type.Optional(Type.String()),
				}, { additionalProperties: false }),
				execute: async (_id, args, signal, _update, ctx) => {
					const sender = me();
					if (!holds()) throw new Error("Only a local turn holding the lead seat opens a main");
					const input = { ...args, sender };
					const { launch, warning } = await prepareMain(ctx, input, s.info.workspace ?? s.at.workspaceId, async () => {
						const net = await d.read(), checkout = cfg.cwd();
						const cwd = args.pool ? undefined : openTarget({ project: args.project, repos: args.topic?.repos && checkRepos(args.topic.repos), checkout });
						return mainFacts({ ...input, stateDir: guiDir, checkout, net, workspace: s.at.workspaceId, ...(cwd && { dispatch: { cwd, sender: { id: sender } } }) });
					}, signal);
					if (!holds() || sender !== me() || signal?.aborted) throw new Error("The lead seat or turn changed");
					const reply = await d.owned({ cmd: "lead-open", args: { ...args, ...launch } }, TRUST_MAX_MS + MAIN_WAIT_MS + 60_000);
					return { content: [{ type: "text", text: String(reply.text) + warning }], details: reply.details };
				},
			});
			registered = true;
		}
		if (!registered) return;
		const active = pi.getActiveTools(), want = holds() ? [...new Set([...active, name])] : active.filter(n => n !== name);
		if (active.length !== want.length) pi.setActiveTools(want);
	});
}

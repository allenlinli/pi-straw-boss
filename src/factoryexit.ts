import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Control } from "./closemain.ts";
import { coordinator, currentLead, projectMains, projectOf, type ProjectMain } from "./factory.ts";
import { heldWork, passReservations, type HeldWork } from "./factorywork.ts";
import { FORK_OWED_ENTRY } from "./owed.ts";
import type { Reach } from "./reach.ts";
import { writeJson } from "./server/record.ts";
import type { Kit } from "./state.ts";

interface Packet extends HeldWork { project: string; to?: string; note: string; move?: string; accepted?: true }
const packetFile = (dir: string, key: string) => join(dir, "factory-exits", `${key}.json`);
const label = (m: ProjectMain) => `${JSON.stringify(m.name)} (${m.id}, ${m.status})`;
const detail = (work: HeldWork) => work.held.join("; ") || "nothing held";
const state = (ms: ProjectMain[]) => `Candidates: ${ms.filter(coordinator).map(label).join(", ") || "none"}. Other mains: ${ms.filter(m => !coordinator(m)).map(m => `${label(m)} ${m.left ? "finished" : m.duty}`).join(", ") || "none"}.`;
const notice = (project: string, receiver: string | undefined, held: boolean) => `Project ${project} has no lead. ${receiver ? `${receiver} took the remaining work.` : held ? "Contact the tower for the handoff." : "No work held."}`;
const reason = (e: unknown) => e instanceof Error ? e.message : String(e);

/** The only two writers are the lead (before delivery) and its one receiver (the receipt). A timeout never redirects a move to a second main. */
export function factoryExit(kit: Kit, reach: Reach, control: Control, remote: () => boolean) {
	const { pi, s, cfg, guiDir, me, role } = kit;
	let receiving = false, leaving: Promise<string> | undefined;
	const checkHere = (to: string, project: string) => {
		if (me() !== to || role() !== "main" || (s.duty ?? "coordinator") !== "coordinator" || projectOf(cfg.cwd()) !== project || s.closing || s.stopped || s.saved.successor || s.saved.wrapped || s.rotating || remote() || s.openedBy?.startsWith("link:")) throw new Error("No longer a local coordinator of the project");
	};
	const receive = async (from: string, key: string, take: boolean) => {
		if (!/^[0-9a-f-]{36}$/.test(key)) throw new Error("Invalid factory exit");
		const file = packetFile(guiDir, key), p = JSON.parse(readFileSync(file, "utf8")) as Packet;
		if (!p.to || p.from !== from || p.to !== me() || p.accepted || currentLead(guiDir, p.project, await reach.read()) !== from) throw new Error("Not this lead or destination");
		checkHere(p.to, p.project);
		if (!take) return;
		if (p.move) {
			const req = { v: 1, sessionId: p.to, path: p.move, append: true, out: undefined as Promise<{ ok: boolean; ids?: number[]; refusal?: string }> | undefined };
			pi.events.emit("todo:import", req);
			const reply = await req.out;
			if (!reply?.ok || !Array.isArray(reply.ids)) throw new Error(reply?.refusal || "No ledger import receipt");
			checkHere(p.to, p.project);
		}
		if (p.replies.length) pi.appendEntry(FORK_OWED_ENTRY, { factory: key, owes: p.replies });
		pi.sendMessage({ customType: "straw-boss-factory", content: `${p.note}\nYou remain a coordinator. Keep the other mains' work with them. Ask the tower to widen your topic if needed. Reply directly to the original senders; a pending decision is not approval.`, display: true }, { triggerTurn: true, deliverAs: "followUp" });
		writeJson(file, { ...p, accepted: true });
	};
	// pi-intercom's session outbox has no quiet delivery. A local custom message wakes nobody.
	control.onFactory("factory-note", async (from, project) => {
		if (projectOf(cfg.cwd()) !== project || role() !== "main" || (s.duty !== "integrator" && s.duty !== "releaser") || remote()) throw new Error("Not a local integration peer");
		const exit = JSON.parse(readFileSync(join(guiDir, "leads", project, "exit.json"), "utf8")) as { from: string; receiver?: string; held: boolean };
		if (exit.from !== from) throw new Error("Not this departure");
		pi.sendMessage({ customType: "straw-boss-factory", content: notice(project, exit.receiver, exit.held), display: true }, { triggerTurn: false });
	});
	control.onFactory("factory-ready", (from, key) => receive(from, key, false));
	control.onFactory("factory-take", async (from, key) => {
		if (receiving) throw new Error("Another handoff is in flight");
		receiving = true;
		try { await receive(from, key, true); } finally { receiving = false; }
	});
	const exit = async (project: string, why: string, target?: string) => {
		const from = me(), key = randomUUID(), file = packetFile(guiDir, key);
		const work = heldWork(kit), open = new Set(work.ids);
		const p: Packet = { ...work, tasks: work.tasks.filter(t => open.has(t.id)), project, note: why };
		const save = () => {
			mkdirSync(join(guiDir, "factory-exits"), { recursive: true, mode: 0o700 });
			writeJson(file, p);
		};
		// A forced close has a bounded lifetime. Keep a recoverable record even if the network never returns.
		if (s.closing && work.held.length) try { save(); } catch { /* try again below; the tower still gets the inventory */ }
		const net = await reach.read().catch(() => undefined);
		const mains = net ? projectMains(guiDir, net).filter(m => m.id !== from && m.project === project) : [];
		const options = state(mains), candidates = mains.filter(m => coordinator(m) && (m.id === target || m.name === target));
		if (target && net && candidates.length !== 1) throw new Error(`Choose one coordinator of your project. ${options}`);
		const to = candidates[0]?.id;
		const verify = () => {
			if (s.lead !== project || me() !== from || role() !== "main" || s.stopped || s.saved.successor || (!s.closing && remote())) throw new Error("Lead or session changed");
		};
		verify();
		const note = `Project ${project} factory closed by ${from}: ${why}. ${options} Held: ${detail(work)}.`;
		Object.assign(p, { note, to });
		let outcome = "Nothing held.", receiver: string | undefined;
		if (work.held.length || to) {
			try {
				save();
				if (!to) throw new Error("No destination named");
				await control.factory(to, "factory-ready", key);
				verify();
				if (work.ids.length) {
					const req = { v: 1, sessionId: from, ids: work.ids, to, expected: work.tasks, out: undefined as Promise<{ ok: boolean; movePath?: string; refusal?: string }> | undefined };
					pi.events.emit("todo:move", req);
					const result = await req.out;
					if (!result?.ok || !result.movePath) throw new Error(result?.refusal || "No ledger move receipt; check tombstones before retrying");
					p.move = result.movePath;
					writeJson(file, p);
					verify();
				}
				passReservations(guiDir, work, to, cfg.now());
				await control.factory(to, "factory-take", key);
				verify();
				if (work.replies.length) pi.appendEntry(FORK_OWED_ENTRY, { factory: key, owed: work.replies.map(r => r.id) });
				receiver = to;
				outcome = `Handed to ${to}. Still held: ${detail(heldWork(kit))}.`;
				try { rmSync(file, { force: true }); } catch { /* a receipt that remains refuses a duplicate */ }
			} catch (error) {
				const recovery = `Recover from ${file}${p.move ? ` and move ${p.move}` : ""}. ${to ? `Check ${to}'s receipt first; recover only to ${to}.` : "Give the work to one coordinator of this project; open one if needed."} ${reason(error)}.`;
				const sent = await reach.callTower(`${note}\n${recovery}`, undefined, false, "blocked").then(() => true, () => false);
				outcome = `Tower ${sent ? "notified" : "unreachable"}. ${recovery} Held at departure: ${detail(work)}.`;
			}
		}
		const held = work.held.length > 0;
		try { writeJson(join(guiDir, "leads", project, "exit.json"), { from, receiver, held, at: cfg.now() }); }
		catch (error) { outcome += ` Could not save the recipient: ${reason(error)}.`; }
		await Promise.all(mains.filter(m => !m.left && ["integrator", "releaser"].includes(m.duty)).map(m => control.factory(m.id, "factory-note", project).catch(() => reach.send(m.id, notice(project, receiver, held), true, false, true).catch(() => undefined))));
		return `${outcome} ${options}`;
	};
	return (why: string, to?: string) => {
		if (!s.lead || s.saved.successor) return Promise.resolve("");
		return leaving ??= exit(s.lead, why, to).finally(() => { leaving = undefined; });
	};
}

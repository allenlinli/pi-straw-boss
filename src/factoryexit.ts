import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { interruptedExit, packetFile, readPacket, type Packet } from "./factoryrecord.ts";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { FactoryChannel } from "./factorychannel.ts";
import { coordinator, currentLead, projectMains, projectOf, type ProjectMain } from "./factory.ts";
import { heldWork, passReservations, type HeldWork } from "./factorywork.ts";
import { FORK_OWED_ENTRY } from "./owed.ts";
import type { Reach } from "./reach.ts";
import { writeJson } from "./server/record.ts";
import type { Kit } from "./state.ts";

const label = (m: ProjectMain) => `${JSON.stringify(m.name)} (${m.id}, ${m.status})`;
const detail = (work: HeldWork) => work.held.join("; ") || "nothing held";
const state = (ms: ProjectMain[]) => `Candidates: ${ms.filter(coordinator).map(label).join(", ") || "none"}. Other mains: ${ms.filter(m => !coordinator(m)).map(m => `${label(m)} ${m.left ? "finished" : m.duty}`).join(", ") || "none"}.`;
const notice = (project: string, receiver: string | undefined, held: boolean) => `Project ${project} has no lead. ${receiver ? `${receiver} took the remaining work.` : held ? "Contact the tower for the handoff." : "No work held."}`;
const reason = (e: unknown) => e instanceof Error ? e.message : String(e);

function checkRetry(p: Packet, current: HeldWork) {
	const tasks = new Map(current.tasks.map(t => [t.id, t]));
	for (const original of p.tasks) {
		const now = tasks.get(original.id), moved = now?.moved as { from?: string; to?: string; moveId?: string } | undefined;
		if (now?.status === "deleted" && moved?.from === p.from && moved.to === p.to && (!p.moveId || p.moveId === moved.moveId)) continue;
		if (!p.move && isDeepStrictEqual(now, original)) continue;
		throw new Error(`Todo #${original.id} no longer matches the factory handoff`);
	}
}

/** The only two writers are the lead (before delivery) and its one receiver (the receipt). A timeout never redirects a move to a second main. */
export function factoryExit(kit: Kit, reach: Reach, channel: FactoryChannel, remote: () => boolean) {
	const { pi, s, cfg, guiDir, me, role } = kit;
	let receiving = false, leaving: Promise<string> | undefined;
	const checkHere = (to: string, project: string) => {
		if (me() !== to || role() !== "main" || (s.duty ?? "coordinator") !== "coordinator" || projectOf(cfg.cwd()) !== project || s.closing || s.stopped || s.saved.successor || s.saved.wrapped || s.rotating || remote() || s.openedBy?.startsWith("link:")) throw new Error("No longer a local coordinator of the project");
	};
	const receive = async (from: string, key: string, take: boolean) => {
		if (!/^[0-9a-f-]{36}$/.test(key)) throw new Error("Invalid factory exit");
		const file = packetFile(guiDir, key), p = readPacket(file);
		if (!p.to || p.from !== from || p.to !== me() || p.accepted || currentLead(guiDir, p.project, await reach.read()) !== from) throw new Error("Not this lead or destination");
		checkHere(p.to, p.project);
		if (!take) return;
		if (p.ids.length && !p.move) throw new Error("No ledger move receipt");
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
	channel.on("factory-note", async (from, project) => {
		if (projectOf(cfg.cwd()) !== project || role() !== "main" || (s.duty !== "integrator" && s.duty !== "releaser") || remote()) throw new Error("Not a local integration peer");
		const exit = JSON.parse(readFileSync(join(guiDir, "leads", project, "exit.json"), "utf8")) as { from: string; receiver?: string; held: boolean };
		if (exit.from !== from) throw new Error("Not this departure");
		pi.sendMessage({ customType: "straw-boss-factory", content: notice(project, exit.receiver, exit.held), display: true }, { triggerTurn: false });
	});
	channel.on("factory-ready", (from, key) => receive(from, key, false));
	channel.on("factory-take", async (from, key) => {
		if (receiving) throw new Error("Another handoff is in flight");
		receiving = true;
		try { await receive(from, key, true); } finally { receiving = false; }
	});
	const acknowledge = (p: Packet, key: string, file: string) => {
		if (p.replies.length && !s.branch().some(e => (e as { data?: { factory?: string } })?.data?.factory === key)) pi.appendEntry(FORK_OWED_ENTRY, { factory: key, owed: p.replies.map(r => r.id) });
		try { rmSync(file, { force: true }); } catch { /* the saved receipt prevents a second delivery */ }
	};
	const exit = async (project: string, why: string, target?: string, restoring = false): Promise<string> => {
		const from = me(), seatAt = s.saved.lead?.at;
		let prior = interruptedExit(guiDir, from, project, seatAt);
		if (prior?.p.accepted) {
			// The receiver committed before this session stopped. Its receipt settles that batch alone.
			acknowledge(prior.p, prior.key, prior.file);
			prior = undefined;
		}
		if (restoring && !prior) return "";
		const key = prior?.key ?? randomUUID(), file = packetFile(guiDir, key);
		const current = heldWork(kit), selected = new Set(current.ids);
		const p: Packet = prior?.p ?? { ...current, tasks: current.tasks.filter(t => selected.has(t.id)), project, seatAt, note: why };
		const save = () => {
			mkdirSync(join(guiDir, "factory-exits"), { recursive: true, mode: 0o700 });
			writeJson(file, p);
		};
		// A forced close has a bounded lifetime. Keep a recoverable record even if the network never returns.
		if (!prior && s.closing && p.held.length) try { save(); } catch { /* try again below; the tower still gets the inventory */ }
		const net = await reach.read().catch(() => undefined);
		const mains = net ? projectMains(guiDir, net).filter(m => m.id !== from && m.project === project) : [];
		const options = state(mains), candidates = mains.filter(m => coordinator(m) && (m.id === target || m.name === target));
		if (prior && target && target !== p.to && (candidates.length !== 1 || candidates[0]?.id !== p.to)) throw new Error(`Recover this handoff only to ${p.to}: ${file}`);
		if (!prior && target && net && candidates.length !== 1) throw new Error(`Choose one coordinator of your project. ${options}`);
		const to = p.to ?? candidates[0]?.id;
		const verify = () => {
			if (s.lead !== project || me() !== from || role() !== "main" || s.stopped || s.saved.successor || (!s.closing && remote())) throw new Error("Lead or session changed");
		};
		verify();
		const note = prior?.p.note ?? `Project ${project} factory closed by ${from}: ${why}. ${options} Held: ${detail(p)}.`;
		Object.assign(p, { note, to });
		let outcome = "Nothing held.", receiver: string | undefined;
		if (p.held.length || to) {
			try {
				if (!prior) save();
				if (!to) throw new Error("No destination named");
				await channel.ask(to, "factory-ready", key);
				verify();
				if (p.ids.length) {
					// The ledger republishes the same move for the original ids and to, with today's full snapshot (including tombstones).
					if (prior) checkRetry(p, current);
					const req = { v: 1, sessionId: from, ids: p.ids, to, expected: current.tasks, out: undefined as Promise<{ ok: boolean; movePath?: string; refusal?: string }> | undefined };
					pi.events.emit("todo:move", req);
					const result = await req.out;
					if (!result?.ok || !result.movePath) throw new Error(result?.refusal || "No ledger move receipt; check tombstones before retrying");
					p.move = result.movePath;
					p.moveId = JSON.parse(readFileSync(p.move, "utf8"))?.moveId;
					save();
					verify();
				}
				passReservations(guiDir, p, to, cfg.now());
				await channel.ask(to, "factory-take", key);
				verify();
				acknowledge(p, key, file);
				receiver = to;
				const left = heldWork(kit);
				outcome = `Handed to ${to}. Still held: ${detail(left)}.`;
				if (!restoring && prior && left.held.some(line => !p.held.includes(line))) return exit(project, why, target);
			} catch (error) {
				// A retry's packet holds the first attempt's batch only; name what the lead took on since.
				const since = prior ? current.held.filter(line => !p.held.includes(line)) : [];
				const later = since.length ? ` Also held since the restart, not in that handoff: ${since.join("; ")}.` : "";
				const recovery = `Recover from ${file}${p.move ? ` and move ${p.move}` : ""}. ${to ? `Check ${to}'s receipt first; recover only to ${to}. If its topic blocks the import, ask the tower to widen that topic first.` : "Give the work to one coordinator of this project; open one if needed."} ${reason(error)}.${later}`;
				const sent = await reach.callTower(`${note}\n${recovery}`, undefined, false, "blocked").then(() => true, () => false);
				outcome = `Tower ${sent ? "notified" : "unreachable"}. ${recovery} Held at departure: ${detail(p)}.`;
			}
		}
		if (restoring) return `Interrupted handoff: ${outcome} You still hold the seat.`;
		const held = p.held.length > 0;
		try { writeJson(join(guiDir, "leads", project, "exit.json"), { from, receiver, held, at: cfg.now() }); }
		catch (error) { outcome += ` Could not save the recipient: ${reason(error)}.`; }
		await Promise.all(mains.filter(m => !m.left && ["integrator", "releaser"].includes(m.duty)).map(m => channel.ask(m.id, "factory-note", project).catch(() => reach.send(m.id, notice(project, receiver, held), true, false, true).catch(() => undefined))));
		return `${outcome} ${options}`;
	};
	let resuming: Promise<void> | undefined;
	const leave = async (why: string, to?: string) => {
		if (resuming) await resuming;
		if (!s.lead || s.saved.successor) return "";
		return leaving ??= exit(s.lead, why, to).finally(() => { leaving = undefined; });
	};
	return Object.assign(leave, { resume() {
		if (!s.lead || s.saved.successor || leaving || resuming) return;
		resuming = exit(s.lead, "", undefined, true).then(line => { if (line) kit.tell(line, "warning"); }, e => kit.tell(reason(e), "warning")).finally(() => { resuming = undefined; });
	} });
}

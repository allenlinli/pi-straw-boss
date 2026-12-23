import type { JoinView, Prefill } from "../src/link/admin.ts";
import { h } from "./dom.ts";
import { countdown } from "./linkmodel.ts";
import { used } from "./kept.ts";
import { teamProject } from "./teamproject.ts";
import { m } from "./sentences.ts";
import { type Act, button } from "./teamactions.ts";

interface Detector { detect(source: HTMLVideoElement): Promise<{ rawValue: string }[]> }
type DetectorClass = new (options: { formats: string[] }) => Detector;
// SAFETY: BarcodeDetector is optional and not in the DOM typings. Pasting also works without it.
const detectorClass = () => (globalThis as unknown as { BarcodeDetector?: DetectorClass }).BarcodeDetector;

/** Create and Join each keep their own inputs and picker for the life of the page. */
function fields() {
	const label = h("input", { type: "text", maxlength: "40", "aria-label": m.link_label() }), share = h("select", { "aria-label": m.link_share() });
	share.append(new Option(m.link_share_status_long(), "status"), new Option(m.link_share_presence_long(), "presence"));
	const project = teamProject();
	const controls = [h("label", null, m.link_label(), label), h("label", null, m.link_share(), share), h("p", null, m.link_project_pick()), ...project.controls];
	const name = () => label.value.trim() ? { label: label.value.trim() } : {};
	return { label, share, project, controls, name };
}

export function teamForms(act: Act, status: HTMLElement) {
	let closed = false;
	const relayIn = h("input", { type: "url", "aria-label": m.link_relay() }), tokenIn = h("input", { type: "password", autocomplete: "off", "aria-label": m.link_token() });
	const submit = (text: string, send: () => ReturnType<Act>, success?: (body: Record<string, unknown>) => void, required?: ReturnType<typeof teamProject>) => {
		const go = h("button", { type: "button", class: "go" }, text);
		let busy = false;
		const update = () => { go.disabled = busy || (!!required && !required.value); };
		required?.onChange(update);
		update();
		const run = async () => {
			if (closed || busy || (required && !required.value)) return;
			busy = true;
			update();
			try {
				const r = await send();
				if (!closed && status.isConnected && r.ok) success?.(r.body);
			} finally { busy = false; update(); }
		};
		go.onclick = run;
		return { go, run };
	};
	const create = fields();
	const { go: createGo } = submit(m.link_create_go(), () => act("create", { relay: relayIn.value.trim(), token: tokenIn.value.trim(), project: create.project.value, share: create.share.value, ...create.name() }), (body) => {
		tokenIn.value = ""; // a team token works once
		status.textContent = m.link_created({ name: String(body.name) });
		createBox.open = false;
		used(createBox);
	}, create.project);
	const createBox = h("details", { class: "link-form" }, h("summary", null, m.link_create_title()), h("p", null, m.link_create_help()), h("label", null, m.link_relay(), relayIn), h("label", null, m.link_token(), tokenIn), ...create.controls, createGo);

	const pasteIn = h("textarea", { rows: "3", placeholder: "strawlink1:…", "aria-label": m.link_paste() });
	const join = fields(), joinProgress = h("div", { class: "link-join-progress" });
	const { go: useFolder, run: useProject } = submit(m.link_use_folder(), () => act("join-project", { project: join.project.value, share: join.share.value }), undefined, join.project);
	let startingWith: string | undefined;
	const { go: joinGo } = submit(m.link_join_go(), () => {
		startingWith = join.project.value;
		return act("join-start", { text: pasteIn.value.trim(), ...join.name() });
	}, () => { used(joinBox); if (startingWith && startingWith === join.project.value) void useProject(); });
	const scanBox = h("div", { class: "link-scan", hidden: "" });
	let stopScan: (() => void) | undefined;
	const scan = button(m.link_scan(), async () => {
		const Detector = detectorClass();
		if (closed || !Detector || !navigator.mediaDevices?.getUserMedia) return;
		if (stopScan) return stopScan();
		const video = h("video", { playsinline: "", muted: "", "aria-label": m.link_scan() });
		let stream: MediaStream | undefined, timer: ReturnType<typeof setInterval> | undefined;
		const release = (s: MediaStream) => s.getTracks().forEach((track) => track.stop());
		const stop = () => {
			if (stopScan !== stop) return;
			stopScan = undefined;
			clearInterval(timer);
			if (stream) release(stream);
			video.srcObject = null;
			scanBox.hidden = true;
			scanBox.replaceChildren();
		};
		stopScan = stop; // A close can race permission, playback or an outstanding detector result.
		try {
			stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "environment" } });
			if (stopScan !== stop) return release(stream);
			if (!scanBox.isConnected) return stop();
			const detector = new Detector({ formats: ["qr_code"] });
			video.srcObject = stream;
			await video.play();
			if (stopScan !== stop || !scanBox.isConnected) return stop();
			scanBox.hidden = false;
			scanBox.replaceChildren(video);
			timer = setInterval(() => {
				if (!scanBox.isConnected) return stop();
				void detector.detect(video).then((found) => {
					if (stopScan !== stop || !scanBox.isConnected) return stop();
					const text = found.map((f) => f.rawValue).find((v) => v.trim().startsWith("strawlink1:"));
					if (text) (stop(), (pasteIn.value = text.trim()));
				}, () => {});
			}, 300);
		} catch (error) {
			if (stopScan !== stop) return;
			stop();
			status.textContent = m.link_camera_failed({ reason: (error as Error).message });
		}
	});
	scan.hidden = !detectorClass();
	const joinBox = h("details", { class: "link-form" }, h("summary", null, m.link_join_title()), h("p", null, m.link_join_help()), pasteIn, scan, scanBox, ...join.controls, joinGo, joinProgress);
	joinBox.addEventListener("toggle", () => { if (!joinBox.open) stopScan?.(); });
	const drawJoin = (j: JoinView | undefined) => {
		if (!j) return void joinProgress.replaceChildren();
		const rows = [];
		if (j.state === "failed") rows.push(h("p", { class: "link-warn" }, j.error ?? ""));
		else if (j.state === "done") rows.push(h("p", null, m.link_join_done()));
		else {
			rows.push(h("p", null, m.link_join_words()), h("p", { class: "link-bigwords" }, j.words.join(" ")), h("p", null, j.pinned ? m.link_join_waiting_pinned() : m.link_join_waiting({ time: countdown(j.expires - Date.now()) })));
			if (j.needsProject) rows.push(h("p", null, m.link_join_need_project()), useFolder);
			else rows.push(h("p", null, m.link_join_project_set()));
		}
		if (j.state !== "done") rows.push(button(m.link_join_cancel(), () => act("join-cancel")));
		joinProgress.replaceChildren(...rows);
	};
	const prefill = (p: Prefill) => {
		const joining = p.kind === "join", target = joining ? join : create;
		if (joining && p.text) pasteIn.value = p.text;
		if (!joining && p.relay) relayIn.value = p.relay;
		target.project.prefill(p.project);
		if (p.label) target.label.value = p.label;
		if (p.share) target.share.value = p.share;
		(joining ? joinBox : createBox).open = true;
		status.textContent = m.link_prefilled({ reason: p.reason });
	};
	const defaults = (label: string, relay?: string) => {
		if (!relayIn.value && relay) relayIn.value = relay;
		join.label.placeholder = create.label.placeholder = label;
	};
	return { createBox, joinBox, drawJoin, prefill, defaults, close() { closed = true; stopScan?.(); } };
}

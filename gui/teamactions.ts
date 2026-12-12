import type { LinkView } from "../src/link/holdertypes.ts";
import type { GuiLinkStatus } from "../src/link/guistatus.ts";
import { h } from "./dom.ts";
import { type Answer, post } from "./post.ts";
import { m } from "./sentences.ts";

const reason = (r: Answer) => r.body.reason ?? m.refused({ status: r.status });
export type Act = (name: string, body?: Record<string, unknown>) => Promise<Answer>;

/** Ordinary actions refresh at once. Setup waits for the next poll; acknowledging a prefill is silent. */
export function teamActions(root: HTMLElement, status: HTMLElement, readStatus: HTMLElement, draw: (view: LinkView, reading?: GuiLinkStatus) => void, unavailable: (state: GuiLinkStatus["state"], transient: boolean) => void, local: boolean) {
	let sent = 0, applied = 0, closed = false, missed = false;
	const detail = h("p", null), diagnostic = h("details", { class: "link-diagnostic" }, h("summary", null, m.link_diagnostic()), detail);
	async function refresh() {
		const turn = ++sent;
		const r = await post("link/state", {}).catch(() => undefined);
		if (closed || !root.isConnected || turn < applied) return;
		applied = turn;
		// control.ts returns a LinkView on success and a separate status even on refusal. Older servers omit the status.
		const code = r?.body.error, reading = r?.body.linkStatus as GuiLinkStatus | undefined;
		const unsupported = code === "no_link" || code === "unavailable";
		const state = reading?.state ?? (unsupported ? "unavailable" : "unknown");
		const view = r?.ok && r.body.view;
		const transient = !view && state === "unknown" && code !== "no_holder" && !unsupported && r?.status !== 401 && r?.status !== 403;
		if (transient && missed) return; // announce the first missed poll, not each retry or change of diagnostic
		missed = transient;
		const error = r?.ok || (code === "no_holder" && (!local || state !== "refused")) ? "" : r ? reason(r) : m.no_answer();
		// Only fold text already shown on this page. Paired no_holder never includes the host diagnostic.
		const seconds = /^The link holder did not answer within (\d+(?:\.\d+)?) s$/.exec(error)?.[1];
		const classified = state === "unavailable" || state === "refused";
		const line = classified ? "" : seconds ? m.link_holder_timeout({ seconds }) : error;
		if (error && (classified || seconds)) {
			if (detail.textContent !== error) { diagnostic.open = false; detail.textContent = error; }
			if (!diagnostic.isConnected) root.querySelector(".link-head")!.append(diagnostic);
		} else diagnostic.remove();
		const warning = transient ? [m.link_home_updating(), line].filter(Boolean).join(" · ") : line;
		if (readStatus.textContent !== warning) readStatus.textContent = warning;
		if (view) return draw(view as LinkView, reading);
		unavailable(state, transient);
	}
	const act: Act = async (name, body = {}) => {
		const r = await post(`link/${name}`, body).catch(() => ({ ok: false, status: 0, body: { reason: m.no_answer() } }));
		if (closed || !root.isConnected) return r;
		status.textContent = r.ok ? "" : reason(r);
		void refresh();
		return r;
	};
	const enable = async () => {
		const r = await post("link/enable", {}).catch(() => undefined);
		status.textContent = r?.ok ? m.link_setup_wait() : (r ? reason(r) : m.no_answer());
	};
	const clearPrefill = () => void post("link/prefill-clear", {}).catch(() => {});
	const watch = (release: () => void) => {
		const stop = () => {
			if (closed) return;
			closed = true;
			clearInterval(timer);
			release();
		};
		const timer = setInterval(() => (root.isConnected ? void refresh() : stop()), 2000);
		void refresh();
		return stop;
	};
	return { act, enable, clearPrefill, watch };
}

type Run = () => void | Promise<unknown>;
/** Irreversible action: the first press asks, the second does it. */
export const sure = (text: string, ask: string, run: Run) => button(text, run, "later", ask);
export function button(text: string, run: Run, cls = "later", ask?: string) {
	const b = h("button", { type: "button", class: cls }, text);
	let armed: ReturnType<typeof setTimeout> | undefined;
	const reset = () => { armed = undefined; b.textContent = text; delete b.dataset.armed; };
	b.onclick = () => {
		if (ask !== undefined && !armed) {
			b.textContent = ask;
			b.dataset.armed = "true";
			armed = setTimeout(reset, 5000);
			return;
		}
		if (armed) { clearTimeout(armed); armed = undefined; }
		b.disabled = true;
		void Promise.resolve(run()).finally(() => { b.disabled = false; if (ask !== undefined) reset(); });
	};
	return b;
}

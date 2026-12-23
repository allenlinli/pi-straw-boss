import assert from "node:assert/strict";
import { test } from "node:test";
import type { Answer } from "pi-better-show";
import { El, page } from "./fake-dom.ts";
import "./pbs-loader.ts";

// Run the package's actual controls, including their cancelable pbs-answer, inside drawBlocks.
class ShadowHost extends El {
	shadowRoot = new El("#shadow-root");
	attachShadow() { return this.shadowRoot; }
	override dispatchEvent(event: Event) {
		super.dispatchEvent(event);
		return !event.defaultPrevented;
	}
}
interface Block extends ShadowHost {
	connectedCallback(): void;
	answered?: Answer["fields"];
}
const tags = new Map<string, new () => Block>();
class Input extends El {}
class TextArea extends El {}
Object.assign(globalThis, {
	HTMLElement: ShadowHost, HTMLInputElement: Input, HTMLTextAreaElement: TextArea,
	CSSStyleSheet: class { replaceSync() {} },
	matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
	customElements: { get: (tag: string) => tags.get(tag), define: (tag: string, ctor: new () => Block) => tags.set(tag, ctor) },
});
Object.assign(page, { createTextNode: String, createDocumentFragment: () => new El("#fragment") });
page.createElement = (tag) => {
	const Element = tags.get(tag);
	if (!Element) return tag === "input" ? new Input(tag) : tag === "textarea" ? new TextArea(tag) : new El(tag);
	const el = Object.assign(new Element(), { tagName: tag });
	el.setAttribute("lang", "zh-TW");
	return el;
};
const { drawBlocks } = await import("../gui/blocks.ts");
function draw(kind: "form" | "options", source: string) {
	const sent: { answer: Answer; text: string }[] = [];
	drawBlocks(page.body as unknown as HTMLElement, `\`\`\`${kind}\n${source}\n\`\`\``, {
		density: "compact",
		async send(answer, text) { sent.push({ answer, text }); return { ok: true }; },
	});
	const block = page.body.querySelector(`pbs-${kind}`) as Block;
	block.connectedCallback(); // an element draws once it is on the page; the fake page calls nothing itself
	return { block, root: block.shadowRoot, sent };
}

test("a multi-question form keeps edits local until Send all, then sb confirms the exact outgoing values before delivery", async () => {
	const { block, root, sent } = draw("form", `questions:
  - name: when
    type: single
    required: true
    other: false
    choices: [Later, {label: Today, value: now}]
  - {name: why, type: text, required: true}`);
	const [later, today] = root.querySelectorAll("input");
	const submit = root.querySelector('[part="submit"]')!;
	assert.equal(submit.textContent, "送出全部答案");
	later.bubble("change");
	assert.equal(root.querySelector('[part="progress"]')?.textContent, "已填 1 / 2 題，留白也能送出");
	const why = root.querySelector('[part="textarea"]')!;
	why.value = "ready";
	why.bubble("input");
	today.bubble("change");
	root.querySelector("form")!.bubble("submit");
	assert.equal(page.body.querySelector(".pbs-confirm"), null, "implicit submission cannot commit the draft");
	assert.equal(sent.length, 0);
	submit.click();
	const text = "User submitted a form in the HTML review pane:\n- when: now\n- why: ready";
	assert.equal(page.body.querySelector(".pbs-confirm-text")?.textContent, text);
	assert.equal(sent.length, 0);
	assert.equal(block.answered, undefined);
	page.body.querySelector(".pbs-confirm-send")!.click();
	const fields = [["when", "now"], ["why", "ready"]];
	assert.deepEqual(sent, [{ answer: { kind: "form", fields, ref: { block: 0 } }, text }]);
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.deepEqual(block.answered, fields);
});

test("a standalone option explicitly says it sends immediately and delivers one pick without a form confirmation", async () => {
	const { block, root, sent } = draw("options", "- {title: Later}\n- {title: Today}");
	const [later, today] = root.querySelectorAll('[part="pick"]');
	assert.equal(today.textContent, "選擇並送出");
	today.click();
	assert.equal(page.body.querySelector(".pbs-confirm"), null);
	const fields = [["picked", "Today"]];
	assert.deepEqual(sent, [{ answer: { kind: "pick", fields, ref: { block: 0 } }, text: 'User picked "Today".' }]);
	assert.equal(block.answered, undefined, "the owner has not yet acknowledged delivery");
	later.click();
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.equal(sent.length, 1);
	assert.deepEqual(block.answered, fields);
});

test("a form can go with blanks, and tells the agent that a question left open, required or not, has no answer", async () => {
	const { block, root, sent } = draw("form", `questions:
  - {name: publish, type: single, required: true, other: false, choices: [Publish, Wait]}
  - {name: why, type: text}`);
	root.querySelector('[part="submit"]')!.click();
	const text = "User submitted a form in the HTML review pane:\n- publish: (no answer)\n- why: (no answer)";
	const fields = [["publish", "(no answer)"], ["why", "(no answer)"]];
	assert.deepEqual(sent, [{ answer: { kind: "form", fields, ref: { block: 0 } }, text }]);
	await new Promise<void>((resolve) => setImmediate(resolve));
	assert.deepEqual(block.answered, fields);
});

test("comments sent without a pick lock the options and tell the agent that none was picked", async () => {
	const { block, root, sent } = draw("options", "- {title: Later}\n- {title: Today}");
	const note = root.querySelector('[part="note"]')!;
	note.value = "Neither: ask again on Monday";
	note.bubble("input");
	root.querySelector('[part="send-note"]')!.click();
	await new Promise<void>((resolve) => setImmediate(resolve));
	const fields = [["pi-note", "Neither: ask again on Monday"]];
	assert.deepEqual(sent.map((s) => s.answer), [{ kind: "pick", fields, ref: { block: 0 } }]);
	assert.match(sent[0]!.text, /^User picked none of the options\./);
	assert.match(sent[0]!.text, /Neither: ask again on Monday/);
	assert.deepEqual(block.answered, fields);
	root.querySelectorAll('[part="pick"]')[1]!.click();
	assert.equal(sent.length, 1);
});

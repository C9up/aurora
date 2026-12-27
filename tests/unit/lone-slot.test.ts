/**
 * A text slot alone in its element is rendered in an empty text node the
 * template already holds, and gets a comment only when it shows something
 * else. What it shows, and what it leaves behind, must not depend on that.
 */
import { describe, expect, it } from "vitest";
import { getTemplate } from "../../src/compile.js";
import { each, html, render, signal } from "../../src/index.js";

function shown(host: Element): string {
	return host.innerHTML.replace(/<!--.*?-->/g, "");
}

describe("aurora > a slot alone in its element", () => {
	it("holds one text node and no comment", () => {
		const host = document.createElement("div");
		render(html`<p>${"a"}</p><p>${() => "b"}</p>`, host);
		expect(host.innerHTML).toBe("<p>a</p><p>b</p>");
	});

	it("keeps the same text node from one text to the next", () => {
		const host = document.createElement("div");
		const text = signal("a");
		render(html`<p>${text}</p>`, host);
		const node = host.querySelector("p")?.firstChild;
		text("b");
		expect(host.querySelector("p")?.firstChild).toBe(node);
		expect(shown(host)).toBe("<p>b</p>");
	});

	it("goes through every kind of value and back", () => {
		const host = document.createElement("div");
		const value = signal<unknown>(undefined);
		const stop = render(html`<p>${() => value()}</p>`, host);
		const steps: Array<[unknown, string]> = [
			["a", "a"],
			[html`<i>x</i>`, "<i>x</i>"],
			[0, "0"],
			[null, ""],
			["", ""],
			[["a", html`<b>y</b>`], "a<b>y</b>"],
			[false, ""],
			[7n, "7"],
			[each([1, 2], String, (n) => html`<u>${n}</u>`), "<u>1</u><u>2</u>"],
			["<z>", "&lt;z&gt;"],
		];
		for (const [next, expected] of steps) {
			value(next);
			expect(shown(host)).toBe(`<p>${expected}</p>`);
		}
		stop();
		expect(host.innerHTML).toBe("");
	});

	it.each([
		["a text", () => "a", ""],
		["an accessor", () => () => "a", ""],
		["a template", () => html`<i>a</i>`, ""],
	])("takes %s out of an element moved elsewhere", (_, value, left) => {
		const host = document.createElement("div");
		const stop = render(html`<div><p>${value()}</p></div>`, host);
		const p = host.querySelector("p");
		if (p === null) throw new Error("no <p>");
		document.createElement("section").append(p);
		stop();
		expect(shown(p)).toBe(left);
	});

	it("shows again after normalize() dropped its empty text", () => {
		const host = document.createElement("div");
		const value = signal<unknown>("a");
		render(html`<p>${() => value()}</p>`, host);
		value("");
		host.normalize();
		value(html`<i>x</i>`);
		expect(shown(host)).toBe("<p><i>x</i></p>");
	});

	it("leaves the template hydration reads with its comment", () => {
		const make = () => html`<p>${"a"}</p>`;
		render(make(), document.createElement("div"));
		const { element } = getTemplate(make().strings);
		expect(element.content.querySelector("p")?.firstChild?.nodeType).toBe(8);
	});

	it("does not start a custom element before it is rendered", () => {
		let made = 0;
		customElements.define(
			"x-lone-slot",
			class extends HTMLElement {
				constructor() {
					super();
					made++;
				}
			},
		);
		render(
			html`<x-lone-slot>${"a"}</x-lone-slot>`,
			document.createElement("div"),
		);
		expect(made).toBe(1);
	});
});

describe("aurora > the URL guard, decided once per template", () => {
	it("still guards the first value and every later one", () => {
		const host = document.createElement("div");
		const url = signal("javascript:alert(1)");
		render(
			html`<a href="${url}"></a><a href="${"JavaScript:x"}"></a><iframe src="${() => url()}"></iframe>`,
			host,
		);
		const values = () =>
			Array.from(host.children, (el) =>
				el.getAttribute(el.localName === "a" ? "href" : "src"),
			);
		expect(values()).toEqual([
			"unsafe:javascript:alert(1)",
			"unsafe:JavaScript:x",
			"unsafe:javascript:alert(1)",
		]);
		url("/ok");
		url("java\tscript:alert(2)");
		expect(values()[0]).toBe("unsafe:java\tscript:alert(2)");
		expect(values()[2]).toBe("unsafe:java\tscript:alert(2)");
	});

	it("leaves the other attributes as they are", () => {
		const host = document.createElement("div");
		render(html`<p title="${"javascript: the good parts"}"></p>`, host);
		expect(host.querySelector("p")?.title).toBe("javascript: the good parts");
	});
});

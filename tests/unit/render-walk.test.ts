/**
 * The nodes of a clone are reached by one walk, and a template with a single
 * element at its top is cloned without a fragment around it. Neither may show.
 */

import { describe, expect, it, vi } from "vitest";
import { each, html, render, signal } from "../../src/index.js";

function text(root: Element): string {
	return (root.textContent ?? "").replace(/\s+/g, " ").trim();
}

describe("aurora > render > walk to the slots", () => {
	it("binds slots at every depth, past others that insert nodes", () => {
		const root = document.createElement("div");
		const icon = () => html`<i></i><b></b>`;
		render(
			html`<ul class="${"l"}"><li>${icon()}${"one"}<em id="${"e"}">${"two"}</em></li><li><span>-</span><span>${"three"}</span></li></ul>`,
			root,
		);
		expect(root.querySelector("ul")?.className).toBe("l");
		expect(root.querySelector("em")?.id).toBe("e");
		expect(root.querySelectorAll("li > i, li > b")).toHaveLength(2);
		expect(text(root)).toBe("onetwo-three");
	});

	it("binds slots at the top level, beside elements and alone", () => {
		const root = document.createElement("div");
		const name = signal("a");
		render(html`${name}<p>${name}</p>${name}`, root);
		expect(text(root)).toBe("aaa");
		name("b");
		expect(text(root)).toBe("bbb");
	});

	it("removes a lone element when its slot changes", () => {
		const root = document.createElement("div");
		const on = signal(true);
		render(
			html`<div>${() => (on() ? html`<p>${"yes"}</p>` : html`<s>no</s>`)}</div>`,
			root,
		);
		on(false);
		expect(root.querySelector("p")).toBeNull();
		expect(text(root)).toBe("no");
		on(true);
		expect(root.querySelectorAll("p, s")).toHaveLength(1);
	});

	it("does not call a handler once its template is disposed", () => {
		const root = document.createElement("div");
		const click = vi.fn();
		const dispose = render(html`<button @click="${click}">x</button>`, root);
		const button = root.querySelector("button");
		button?.dispatchEvent(new Event("click"));
		dispose();
		button?.dispatchEvent(new Event("click"));
		expect(click).toHaveBeenCalledTimes(1);
	});
});

describe("aurora > each > rows moved by something else", () => {
	function list() {
		const root = document.createElement("div");
		const items = signal(["a", "b", "c"]);
		render(
			html`<ul>${each(
				items,
				(i) => i,
				(i) => html`<li>${i}</li>`,
			)}</ul><p></p>`,
			root,
		);
		const ul = root.querySelector("ul");
		const p = root.querySelector("p");
		if (ul === null || p === null) throw new Error("not rendered");
		return { ul, p, items };
	}

	it("puts them back in order at the next update", () => {
		const { ul, items } = list();
		const [first, second] = ul.querySelectorAll("li");
		if (first === undefined || second === undefined) throw new Error("no rows");
		// A drag and drop library takes the marker along or not: move both.
		const marker = first.previousSibling;
		if (marker !== null) ul.appendChild(marker);
		ul.appendChild(first);
		items(["a", "b"]);
		expect(text(ul)).toBe("ab");
	});

	it("empties a list whose row was taken elsewhere", () => {
		const { ul, items } = list();
		const [, second] = ul.querySelectorAll("li");
		if (second === undefined) throw new Error("no row");
		const marker = second.previousSibling;
		if (marker !== null) ul.insertBefore(marker, ul.firstChild);
		ul.insertBefore(second, marker?.nextSibling ?? null);
		items([]);
		expect(ul.querySelectorAll("li")).toHaveLength(0);
		items(["d"]);
		expect(text(ul)).toBe("d");
	});

	it("leaves what stands outside the list when it empties", () => {
		const root = document.createElement("div");
		const items = signal(["a", "b"]);
		render(
			html`<ul><li>head</li>${each(
				items,
				(i) => i,
				(i) => html`<li>${i}</li>`,
			)}<li>foot</li></ul>`,
			root,
		);
		items([]);
		expect(text(root)).toBe("headfoot");
	});
});

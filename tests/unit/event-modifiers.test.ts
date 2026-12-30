/**
 * `@submit.prevent`, `@keydown.enter`: the same on a fresh render and on a
 * hydrated one, so every case runs on both.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	component,
	html,
	hydrate,
	render,
	renderToString,
	type TemplateResult,
} from "../../src/index.js";

let host: HTMLElement;

beforeEach(() => {
	host = document.createElement("div");
	document.body.appendChild(host);
});

afterEach(() => {
	host.remove();
	Reflect.deleteProperty(globalThis, "__AURORA_DEV__");
	vi.restoreAllMocks();
});

const mounts: Array<[string, (view: () => TemplateResult) => void]> = [
	["rendered", (view) => void render(component(view)(), host)],
	[
		"hydrated",
		(view) => {
			const Page = component(view);
			host.innerHTML = renderToString(Page());
			hydrate(host, Page);
		},
	],
];

function el(selector: string): Element {
	const found = host.querySelector(selector);
	if (found === null) throw new Error(`no ${selector}`);
	return found;
}

function press(target: Element, key: string, init: KeyboardEventInit = {}) {
	const event = new KeyboardEvent("keydown", {
		key,
		bubbles: true,
		cancelable: true,
		...init,
	});
	target.dispatchEvent(event);
	return event;
}

describe.each(mounts)("aurora > event modifiers > %s", (_, mount) => {
	it("prevent and stop", () => {
		const outer = vi.fn();
		const inner = vi.fn();
		mount(
			() =>
				html`<div @ping=${outer}><p @ping.prevent.stop=${inner}>x</p></div>`,
		);
		const event = new Event("ping", { bubbles: true, cancelable: true });
		el("p").dispatchEvent(event);
		expect(inner.mock.calls).toEqual([[event]]);
		expect(outer).not.toHaveBeenCalled();
		expect(event.defaultPrevented).toBe(true);
	});

	it("once", () => {
		const seen = vi.fn();
		mount(() => html`<p @click.once=${seen}>x</p>`);
		el("p").dispatchEvent(new MouseEvent("click"));
		el("p").dispatchEvent(new MouseEvent("click"));
		expect(seen).toHaveBeenCalledTimes(1);
	});

	it("self ignores what comes from inside", () => {
		const seen = vi.fn();
		mount(() => html`<div @ping.self.prevent=${seen}><p>x</p></div>`);
		const inside = new Event("ping", { bubbles: true, cancelable: true });
		el("p").dispatchEvent(inside);
		expect(seen).not.toHaveBeenCalled();
		expect(inside.defaultPrevented).toBe(false);
		el("div").dispatchEvent(new Event("ping"));
		expect(seen).toHaveBeenCalledTimes(1);
	});

	it("a key filters, before anything is prevented, in any order", () => {
		const seen = vi.fn();
		mount(() => html`<input @keydown.prevent.enter.once=${seen}>`);
		expect(press(el("input"), "a").defaultPrevented).toBe(false);
		expect(press(el("input"), "Enter").defaultPrevented).toBe(true);
		press(el("input"), "Enter");
		expect(seen).toHaveBeenCalledTimes(1);
	});

	it("two keys mean either", () => {
		const seen: string[] = [];
		mount(
			() =>
				html`<p @keydown.enter.space=${(e: KeyboardEvent) => seen.push(e.key)}>x</p>`,
		);
		for (const key of ["Enter", " ", "ArrowUp"]) press(el("p"), key);
		expect(seen).toEqual(["Enter", " "]);
	});

	it.each([
		["escape", "Escape"],
		["up", "ArrowUp"],
		["down", "ArrowDown"],
		["left", "ArrowLeft"],
		["right", "ArrowRight"],
	])("knows %s", (name, key) => {
		const seen = vi.fn();
		// The name is part of the template's text, so each one is a template.
		const strings = Object.assign([`<p @keydown.${name}=`, ">x</p>"], {
			raw: [],
		});
		mount(() => html(strings, seen));
		press(el("p"), key);
		press(el("p"), "x");
		expect(seen).toHaveBeenCalledTimes(1);
	});

	it("a held key is asked for as well", () => {
		const seen = vi.fn();
		mount(() => html`<p @keydown.ctrl.shift.enter=${seen}>x</p>`);
		press(el("p"), "Enter", { ctrlKey: true });
		press(el("p"), "Enter", { ctrlKey: true, shiftKey: true });
		expect(seen).toHaveBeenCalledTimes(1);
	});

	it("leaves the Enter that accepts a composed character alone", () => {
		const seen = vi.fn();
		mount(() => html`<input @keydown.enter=${seen}>`);
		press(el("input"), "Enter", { isComposing: true });
		expect(seen).not.toHaveBeenCalled();
	});

	it("an app's own dotted name is listened to whole", () => {
		const names: string[] = [];
		const note = (e: Event) => names.push(e.type);
		mount(
			() =>
				html`<p @app.saved=${note} @wallet.enter=${note} @app.closed.once=${note}>x</p>`,
		);
		for (const name of [
			"app.saved",
			"wallet.enter",
			"app.closed",
			"app.closed",
			"app",
			"wallet",
		]) {
			el("p").dispatchEvent(new Event(name));
		}
		expect(names).toEqual(["app.saved", "wallet.enter", "app.closed"]);
	});

	it("calls the listener on its element, a click with its place", () => {
		let self: unknown;
		let place: unknown;
		mount(
			() =>
				html`<button @click.stop=${function (this: unknown, e: Event) {
					self = this;
					place = Reflect.get(e, "locationX");
				}}>x</button>`,
		);
		el("button").dispatchEvent(new MouseEvent("click", { clientX: 3 }));
		expect(self).toBe(el("button"));
		expect(place).toBeTypeOf("number");
	});
});

describe("aurora > event modifiers", () => {
	it("are not written by the server", () => {
		const out = renderToString(
			html`<form @submit.prevent=${() => {}}><input @keydown.enter=${() => {}}></form>`,
		);
		expect(out).not.toMatch(/submit|keydown|prevent|enter/);
	});

	it("a misspelt one is reported in development, once, and only then", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		render(html`<p @keydown.entr=${() => {}}>x</p>`, host);
		expect(warn).not.toHaveBeenCalled();
		Reflect.set(globalThis, "__AURORA_DEV__", true);
		const view = () =>
			html`<p @submit.prevnt=${() => {}} @app.saved=${() => {}}>x</p>`;
		render(view(), host);
		render(view(), host);
		expect(warn).toHaveBeenCalledTimes(1);
		expect(String(warn.mock.calls[0])).toContain('"prevnt"');
	});

	describe.each(mounts)("on a gesture, %s", (_, mount) => {
		function tap(target: Element): void {
			const at = { bubbles: true, pointerId: 1, isPrimary: true, button: 0 };
			target.dispatchEvent(new PointerEvent("pointerdown", at));
			vi.advanceTimersByTime(600);
			target.dispatchEvent(new PointerEvent("pointerup", at));
		}

		beforeEach(() => void vi.useFakeTimers());
		afterEach(() => void vi.useRealTimers());

		it("still recognizes it, once if asked", () => {
			const seen: string[] = [];
			mount(
				() =>
					html`<b @longpress.once=${(e: { type: string }) => seen.push(e.type)}></b>`,
			);
			tap(el("b"));
			tap(el("b"));
			expect(seen).toEqual(["longpress"]);
		});

		it("still recognizes it with a modifier that means nothing there", () => {
			let seen = 0;
			mount(() => html`<b @longpress.prevent=${() => seen++}></b>`);
			tap(el("b"));
			expect(seen).toBe(1);
		});
	});

	it("says while developing which modifiers mean nothing on a gesture", () => {
		Reflect.set(globalThis, "__AURORA_DEV__", true);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		render(html`<b @swipe.stop=${() => {}} @pan.once=${() => {}}></b>`, host);
		expect(warn).toHaveBeenCalledTimes(1);
		expect(String(warn.mock.calls[0])).toContain("@swipe.stop");
	});
});

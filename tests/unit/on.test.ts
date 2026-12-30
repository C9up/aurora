/**
 * `on()`: listeners on the window, the document, any target, or an element
 * held by a ref, that end with what started them.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	component,
	effect,
	html,
	hydrate,
	on,
	ref,
	render,
	renderToString,
	signal,
} from "../../src/index.js";

let host: HTMLElement;

beforeEach(() => {
	host = document.createElement("div");
	document.body.appendChild(host);
});

afterEach(() => {
	host.remove();
	vi.restoreAllMocks();
});

describe("aurora > on", () => {
	it.each([
		["window", () => window],
		["document", () => document],
	] as const)("listens on the %s until unmount", (name, target) => {
		const seen = vi.fn();
		const Page = component(() => {
			if (name === "window") on("window", "ping", seen);
			else on("document", "ping", seen);
			return html`<p>x</p>`;
		});
		const unmount = render(Page(), host);
		const event = new Event("ping");
		target().dispatchEvent(event);
		expect(seen.mock.calls).toEqual([[event]]);
		unmount();
		target().dispatchEvent(new Event("ping"));
		expect(seen).toHaveBeenCalledTimes(1);
	});

	it("types the event from the target and the name", () => {
		on("window", "keydown", (event) => event.key.length)();
		on("document", "visibilitychange", (event) => event.type.length)();
		on(ref<HTMLInputElement>(), "input", (event) => event.target)();
		on(host, "pointerdown", (event) => event.pointerId.toFixed())();
		on(new EventTarget(), "anything", (event) => event.type.length)();
		// @ts-expect-error a keyboard event has no pointer
		on("window", "keydown", (event) => event.pointerId)();
	});

	it("listens to a target of any kind, and to none", () => {
		const target = new EventTarget();
		const seen = vi.fn();
		const stop = on(target, "x", seen);
		target.dispatchEvent(new Event("x"));
		stop();
		stop();
		target.dispatchEvent(new Event("x"));
		expect(seen).toHaveBeenCalledTimes(1);
		on(null, "x", seen)();
	});

	it("listens again with the effect it is in, once", () => {
		const target = new EventTarget();
		const name = signal("a");
		const seen: string[] = [];
		const stop = effect(() => {
			on(target, name(), (event) => seen.push(event.type));
		});
		name("b");
		target.dispatchEvent(new Event("a"));
		target.dispatchEvent(new Event("b"));
		stop();
		target.dispatchEvent(new Event("b"));
		expect(seen).toEqual(["b"]);
	});

	it("follows a ref: when it arrives, moves and leaves", () => {
		const box = ref<HTMLElement>();
		const which = signal<"a" | "b" | null>("a");
		const seen: string[] = [];
		const Page = component(() => {
			on(box, "ping", (event) =>
				seen.push(event.target instanceof HTMLElement ? event.target.id : ""),
			);
			return html`<div>${() => {
				const id = which();
				if (id === null) return null;
				return id === "a"
					? html`<i id="a" ref=${box}></i>`
					: html`<b id="b" ref=${box}></b>`;
			}}</div>`;
		});
		const unmount = render(Page(), host);
		const a = host.querySelector("#a");
		a?.dispatchEvent(new Event("ping"));
		which("b");
		const b = host.querySelector("#b");
		a?.dispatchEvent(new Event("ping"));
		b?.dispatchEvent(new Event("ping"));
		which(null);
		b?.dispatchEvent(new Event("ping"));
		expect(seen).toEqual(["a", "b"]);
		which("a");
		const again = host.querySelector("#a");
		again?.dispatchEvent(new Event("ping"));
		unmount();
		again?.dispatchEvent(new Event("ping"));
		expect(seen).toEqual(["a", "b", "a"]);
	});

	it("reaches a hydrated element", () => {
		const box = ref<HTMLElement>();
		const seen = vi.fn();
		const Page = component(() => {
			on(box, "ping", seen);
			return html`<p ref=${box}>x</p>`;
		});
		host.innerHTML = renderToString(Page());
		hydrate(host, Page);
		host.querySelector("p")?.dispatchEvent(new Event("ping"));
		expect(seen).toHaveBeenCalledTimes(1);
	});

	it("once means once, whatever the ref goes through", () => {
		const box = ref<EventTarget>();
		const [a, b] = [new EventTarget(), new EventTarget()];
		const held = signal<EventTarget>(a);
		const seen = vi.fn();
		on(held, "x", seen, { once: true });
		a.dispatchEvent(new Event("x"));
		held(b);
		b.dispatchEvent(new Event("x"));
		expect(seen).toHaveBeenCalledTimes(1);
		expect(box()).toBeNull();
	});

	it("does not subscribe an effect that sends the event", () => {
		const target = new EventTarget();
		const other = signal(0);
		on(target, "x", () => other());
		let runs = 0;
		effect(() => {
			runs++;
			target.dispatchEvent(new Event("x"));
		});
		other(1);
		expect(runs).toBe(1);
	});

	it("of a component not shown, hears nothing", () => {
		const target = new EventTarget();
		const seen = vi.fn();
		let stopped = () => {};
		const Page = component(() => {
			on(target, "x", seen);
			on(() => target, "x", seen);
			on(target, "x", seen, { once: true });
			stopped = on(target, "x", seen);
			return html`<p>x</p>`;
		});
		const page = Page();
		target.dispatchEvent(new Event("x"));
		expect(seen).not.toHaveBeenCalled();
		stopped();
		const unmount = render(page, host);
		target.dispatchEvent(new Event("x"));
		expect(seen).toHaveBeenCalledTimes(3);
		target.dispatchEvent(new Event("x"));
		expect(seen).toHaveBeenCalledTimes(5);
		unmount();
		target.dispatchEvent(new Event("x"));
		expect(seen).toHaveBeenCalledTimes(5);
	});
});

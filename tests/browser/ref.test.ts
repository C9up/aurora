import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	component,
	html,
	hydrate,
	onMount,
	ref,
	renderToString,
	signal,
} from "../../src/index.js";

/**
 * What a ref is for, where it can be checked: an element the browser has laid
 * out and can focus. jsdom measures every box as zero.
 */
describe("aurora > browser > ref", () => {
	let container: HTMLElement;

	beforeEach(() => {
		container = document.createElement("div");
		document.body.appendChild(container);
	});

	afterEach(() => {
		vi.restoreAllMocks();
		container.remove();
	});

	it("focuses and measures the server's element, without a warning", () => {
		const warn = vi.spyOn(console, "warn");
		const error = vi.spyOn(console, "error");
		const field = ref<HTMLInputElement>();
		let width = 0;
		const Page = component(() => {
			onMount(() => {
				field()?.focus();
				width = field()?.getBoundingClientRect().width ?? 0;
			});
			return html`<label>Name <input ref=${field} style="width:120px"></label>`;
		});
		container.innerHTML = renderToString(Page());
		expect(container.innerHTML).not.toContain("ref");
		const served = container.querySelector("input");
		hydrate(container, Page);
		expect(field()).toBe(served);
		expect(document.activeElement).toBe(served);
		expect(width).toBeGreaterThan(100);
		expect(warn).not.toHaveBeenCalled();
		expect(error).not.toHaveBeenCalled();
	});

	it("focuses an element a slot brings after hydration", () => {
		const open = signal(false);
		const Page = component(
			() =>
				html`<p>${() =>
					open()
						? html`<input ref=${(el: HTMLElement) => el.focus()}>`
						: null}</p>`,
		);
		container.innerHTML = renderToString(Page());
		hydrate(container, Page);
		open(true);
		const input = container.querySelector("input");
		expect(input).not.toBeNull();
		expect(document.activeElement).toBe(input);
	});
});

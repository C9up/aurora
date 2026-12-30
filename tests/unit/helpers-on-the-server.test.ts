// @vitest-environment node
/**
 * What a component listens to and starts, on a real server: no window, no
 * document, and nothing left behind, with no guard in the component.
 */
import { afterEach, expect, it, vi } from "vitest";
import {
	component,
	debounce,
	hotkey,
	html,
	interval,
	on,
	ref,
	renderToString,
	timeout,
} from "../../src/index.js";

afterEach(() => {
	vi.useRealTimers();
});

it("renders the page, starts nothing and throws nothing", () => {
	vi.useFakeTimers();
	const stops: Array<() => void> = [];
	const Page = component(() => {
		const box = ref<HTMLElement>();
		const save = debounce(() => {}, 1);
		stops.push(
			on("window", "resize", () => {}),
			on("document", "click", () => {}),
			on(box, "scroll", () => {}),
			hotkey("mod+k", () => {}),
			interval(() => {}, 1),
			timeout(() => {}, 1),
			save.flush,
		);
		return html`<p ref=${box} @click.prevent=${() => {}}>x</p>`;
	});
	const page = Page();
	expect(vi.getTimerCount()).toBe(0);
	expect(renderToString(page)).toMatch(/^(<!--.*?-->)*<p[^>]*>x<\/p>/);
	expect(vi.getTimerCount()).toBe(0);
	for (const stop of stops) stop();
});

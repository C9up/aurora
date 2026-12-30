import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { userEvent } from "vitest/browser";
import {
	component,
	hotkey,
	html,
	hydrate,
	on,
	ref,
	renderToString,
} from "../../src/index.js";

/** With real keys and a real scroll, on a page the server rendered. */
describe("aurora > browser > on, hotkey and event modifiers", () => {
	let container: HTMLElement;

	beforeEach(() => {
		container = document.createElement("div");
		document.body.appendChild(container);
	});

	afterEach(() => container.remove());

	it("scroll of a ref, keys typed in a field, a form sent", async () => {
		const box = ref<HTMLElement>();
		const field = ref<HTMLInputElement>();
		const scrolled = vi.fn();
		const added = vi.fn();
		const sent = vi.fn();
		const searched = vi.fn();
		const Page = component(() => {
			on(box, "scroll", scrolled);
			hotkey("/", searched);
			hotkey("ctrl+j", searched);
			return html`<div ref=${box} style="height:20px;overflow:auto"><p style="height:200px">x</p></div>
				<form @submit.prevent=${sent}>
					<input ref=${field} @keydown.escape=${added}>
				</form>`;
		});
		container.innerHTML = renderToString(Page());
		const dispose = hydrate(container, Page);

		box()?.scrollTo({ top: 50 });
		await vi.waitFor(() => expect(scrolled).toHaveBeenCalled());

		field()?.focus();
		await userEvent.keyboard("a/");
		expect(field()?.value).toBe("a/");
		expect(searched).not.toHaveBeenCalled();
		await userEvent.keyboard("{Control>}j{/Control}");
		expect(searched).toHaveBeenCalledTimes(1);
		await userEvent.keyboard("{Escape}");
		expect(added).toHaveBeenCalledTimes(1);
		// Not prevented, this would leave the page.
		await userEvent.keyboard("{Enter}");
		expect(sent).toHaveBeenCalledTimes(1);

		field()?.blur();
		dispose();
		await userEvent.keyboard("/");
		expect(searched).toHaveBeenCalledTimes(1);
	});
});

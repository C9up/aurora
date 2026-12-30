/**
 * A component's setup may create effects and memos, which subscribe to what
 * they read at once. The client disposes them at unmount; the server has no
 * unmount, so `renderToString` has to be the end of their life — otherwise a
 * signal that outlives the request (a module-level store, a service's state)
 * gains one dead observer per render, each keeping that request's tree alive.
 */
import { describe, expect, it, vi } from "vitest";
import {
	auroraRoute,
	component,
	effect,
	html,
	memo,
	mountLiveSession,
	onUnmount,
	renderToString,
	signal,
} from "../../src/index.js";
import { observerCount, onDispose } from "../../src/reactive.js";
import type { AuroraResponse } from "../../src/route.js";

const theme = signal("light");

const Label = component(() => {
	const label = memo(() => `theme:${theme()}`);
	effect(() => {
		theme();
	});
	return html`<span>${label}</span>`;
});

describe("aurora > SSR > disposal of what a setup created", () => {
	it("leaves no observer on a shared signal after many renders", () => {
		expect(observerCount(theme)).toBe(0);
		for (let i = 0; i < 100; i++) {
			expect(renderToString(Label())).toContain("theme:light");
		}
		expect(observerCount(theme)).toBe(0);
	});

	it("disposes nested components, those built inside an accessor, and those another component returns", () => {
		const Wrapper = component(() => Label());
		const Page = component(() => {
			const local = memo(() => theme().length);
			return html`<main>${Label()}${() => Label()}${[Label(), Wrapper()]}<i>${local}</i></main>`;
		});
		for (let i = 0; i < 10; i++) renderToString(Page());
		expect(observerCount(theme)).toBe(0);
	});

	it("disposes the components built and not shown", () => {
		const Tabs = component((props: { panels: unknown[] }) => {
			return html`<div>${props.panels[0]}</div>`;
		});
		const Page = component(() => {
			const kept = Label();
			const open = signal(false);
			return html`${Tabs({ panels: [Label(), Label()] })}${() => (open() ? kept : null)}${() => {
				Label();
				return "x";
			}}`;
		});
		for (let i = 0; i < 3; i++) renderToString(Page());
		expect(observerCount(theme)).toBe(0);
	});

	it("disposes what a setup built before it threw", () => {
		const Failing = component(() => {
			Label();
			throw new Error("setup failed");
		});
		expect(() => Failing()).toThrow("setup failed");
		expect(observerCount(theme)).toBe(0);
	});

	it("disposes what a page built outside any component", async () => {
		let sent = "";
		const response: AuroraResponse = {
			status: () => response,
			header: () => response,
			send: (body) => {
				sent = body;
			},
		};
		const route = auroraRoute({
			render: () => {
				Label();
				return html`<p>${Label()}</p>`;
			},
		});
		await route({ request: undefined, response });
		expect(sent).toContain("theme:light");
		expect(observerCount(theme)).toBe(0);
	});

	it("one teardown that throws does not keep the others from running", () => {
		const log = vi.spyOn(console, "error").mockImplementation(() => {});
		const Page = component(() => {
			onDispose(() => {
				throw new Error("teardown");
			});
			return html`<p>${Label()}</p>`;
		});
		expect(renderToString(Page())).toContain("theme:light");
		expect(observerCount(theme)).toBe(0);
		expect(log).toHaveBeenCalledTimes(1);
		log.mockRestore();
	});

	it("disposes even when the render throws", () => {
		const Broken = component(() => {
			memo(() => theme());
			return html`<a ${"onclick"}="x">`;
		});
		expect(() => renderToString(Broken())).toThrow();
		expect(observerCount(theme)).toBe(0);
	});

	it("ends what a setup began when the setup itself throws", () => {
		const Failing = component(() => {
			memo(() => theme());
			throw new Error("setup failed");
		});
		expect(() => Failing()).toThrow("setup failed");
		expect(observerCount(theme)).toBe(0);
	});

	it("leaves onUnmount alone: nothing mounted on the server", () => {
		let unmounted = 0;
		const Hooked = component(() => {
			onUnmount(() => {
				unmounted += 1;
			});
			return html`<p>x</p>`;
		});
		renderToString(Hooked());
		expect(unmounted).toBe(0);
	});

	it("keeps a live session's components running until the session ends", () => {
		const session = mountLiveSession(() => ({
			view: html`<div>${Label()}</div>`,
			handlers: { dark: () => theme("dark") },
		}));
		session.renderToString();
		session.renderToString();
		const watched = observerCount(theme);
		expect(watched).toBeGreaterThan(0);
		session.dispatch("dark");
		expect(session.renderToString()).toContain("theme:dark");
		session.dispose();
		expect(observerCount(theme)).toBe(0);
		theme("light");
	});
});

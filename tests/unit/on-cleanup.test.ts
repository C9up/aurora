/**
 * `onCleanup` ends with whatever is being built: a component's setup, an
 * effect's run, a list row. It used to need a running effect, and what a
 * component registered was dropped without a word.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as core from "../../src/core.js";
import {
	component,
	each,
	effect,
	html,
	hydrate,
	memo,
	onCleanup,
	onMount,
	onUnmount,
	render,
	renderToString,
	signal,
	untrack,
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

describe("aurora > onCleanup > in a component", () => {
	it("runs once, at unmount", () => {
		const cleanup = vi.fn();
		const Page = component(() => {
			onCleanup(cleanup);
			return html`<p>x</p>`;
		});
		const dispose = render(Page(), host);
		expect(cleanup).not.toHaveBeenCalled();
		dispose();
		dispose();
		expect(cleanup).toHaveBeenCalledTimes(1);
	});

	it("runs once at unmount of a hydrated component", () => {
		const cleanup = vi.fn();
		const Page = component(() => {
			onCleanup(cleanup);
			return html`<p>x</p>`;
		});
		host.innerHTML = "<p>x</p>";
		const dispose = hydrate(host, () => Page());
		expect(cleanup).not.toHaveBeenCalled();
		dispose();
		expect(cleanup).toHaveBeenCalledTimes(1);
	});

	it("runs when a slot stops showing the component", () => {
		const cleanup = vi.fn();
		const shown = signal(false);
		const Panel = component(() => {
			onCleanup(cleanup);
			return html`<p>panel</p>`;
		});
		const dispose = render(html`<div>${() => shown() && Panel()}</div>`, host);
		shown(true);
		expect(cleanup).not.toHaveBeenCalled();
		shown(false);
		expect(cleanup).toHaveBeenCalledTimes(1);
		dispose();
		expect(cleanup).toHaveBeenCalledTimes(1);
	});

	it("runs with its own row of an each, not when the list changes", () => {
		const gone: string[] = [];
		const items = signal(["a", "b"]);
		const Row = component<{ id: string }>(({ id }) => {
			onCleanup(() => gone.push(`component ${id}`));
			return html`<li>${id}</li>`;
		});
		const dispose = render(
			html`<ul>${each(
				items,
				(id) => id,
				(item) => {
					const id = item();
					onCleanup(() => gone.push(`row ${id}`));
					return html`${Row({ id })}`;
				},
			)}</ul>`,
			host,
		);
		items(["a", "b", "c"]);
		expect(gone).toEqual([]);
		items(["a", "c"]);
		expect(gone.sort()).toEqual(["component b", "row b"]);
		dispose();
		expect(gone).toHaveLength(6);
	});

	it("works in onMount, before or after the hook returns", () => {
		const cleanup = vi.fn();
		const Page = component(() => {
			onMount(() => {
				onCleanup(cleanup);
			});
			return html`<p>x</p>`;
		});
		render(Page(), host)();
		expect(cleanup).toHaveBeenCalledTimes(1);
	});

	it("one that throws does not keep the others from running", () => {
		const after = vi.fn();
		const Page = component(() => {
			onCleanup(() => {
				throw new Error("broken");
			});
			onCleanup(after);
			onUnmount(after);
			return html`<p>x</p>`;
		});
		render(Page(), host)();
		expect(after).toHaveBeenCalledTimes(2);
		expect(host.childNodes).toHaveLength(0);
	});

	it("runs when the setup throws after registering it", () => {
		const cleanup = vi.fn();
		const Broken = component(() => {
			onCleanup(cleanup);
			throw new Error("setup failed");
		});
		expect(() => Broken()).toThrow("setup failed");
		expect(cleanup).toHaveBeenCalledTimes(1);
	});
});

describe("aurora > onCleanup > in an effect or a memo", () => {
	it("runs before each re-run and on dispose", () => {
		const log: string[] = [];
		const n = signal(1);
		const stop = effect(() => {
			const value = n();
			log.push(`run ${value}`);
			onCleanup(() => log.push(`clean ${value}`));
		});
		n(2);
		stop();
		expect(log).toEqual(["run 1", "clean 1", "run 2", "clean 2"]);
	});

	it("still does inside untrack", () => {
		const cleanup = vi.fn();
		const n = signal(1);
		const stop = effect(() => {
			n();
			untrack(() => onCleanup(cleanup));
		});
		n(2);
		expect(cleanup).toHaveBeenCalledTimes(1);
		stop();
		expect(cleanup).toHaveBeenCalledTimes(2);
	});

	it("runs before a memo computes again", () => {
		const cleanup = vi.fn();
		const n = signal(1);
		const double = memo(() => {
			onCleanup(cleanup);
			return n() * 2;
		});
		n(2);
		expect(double()).toBe(4);
		expect(cleanup).toHaveBeenCalledTimes(1);
	});

	it("an effect of a component keeps its own, apart from the component's", () => {
		const log: string[] = [];
		const n = signal(1);
		const Page = component(() => {
			onCleanup(() => log.push("component"));
			effect(() => {
				n();
				onCleanup(() => log.push("effect"));
			});
			return html`<p>x</p>`;
		});
		const dispose = render(Page(), host);
		n(2);
		expect(log).toEqual(["effect"]);
		dispose();
		expect(log.sort()).toEqual(["component", "effect", "effect"]);
	});
});

describe("aurora > onCleanup > stopping early", () => {
	it("runs the cleanup at once, and not again at unmount", () => {
		const cleanup = vi.fn();
		let stop = () => {};
		const Page = component(() => {
			stop = onCleanup(cleanup);
			return html`<p>x</p>`;
		});
		const dispose = render(Page(), host);
		stop();
		expect(cleanup).toHaveBeenCalledTimes(1);
		stop();
		dispose();
		stop();
		expect(cleanup).toHaveBeenCalledTimes(1);
	});

	it("does the same in an effect", () => {
		const cleanup = vi.fn();
		let early = () => {};
		const stop = effect(() => {
			early = onCleanup(cleanup);
		});
		early();
		early();
		stop();
		expect(cleanup).toHaveBeenCalledTimes(1);
	});
});

describe("aurora > onCleanup > where nothing ends", () => {
	const lost = () => onCleanup(() => {});

	it("warns once per call site in development", () => {
		Reflect.set(globalThis, "__AURORA_DEV__", true);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		for (let i = 0; i < 3; i++) lost();
		expect(warn).toHaveBeenCalledTimes(1);
		expect(warn.mock.calls[0]?.[0]).toContain("onCleanup");
		for (let i = 0; i < 3; i++) onCleanup(() => {});
		expect(warn).toHaveBeenCalledTimes(2);
	});

	it("says nothing in production, and the function returned still works", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const cleanup = vi.fn();
		const stop = onCleanup(cleanup);
		stop();
		stop();
		expect(cleanup).toHaveBeenCalledTimes(1);
		expect(warn).not.toHaveBeenCalled();
	});
});

describe("aurora > onCleanup > on the server", () => {
	it("ends with the response, without a warning or a failed render", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const cleanup = vi.fn();
		const Page = component(() => {
			// What a page written for the browser does: there is no `document`.
			onCleanup(() => {
				throw new ReferenceError("document is not defined");
			});
			onCleanup(cleanup);
			return html`<p>x</p>`;
		});
		expect(renderToString(Page())).toContain("<p>x</p>");
		expect(cleanup).toHaveBeenCalledTimes(1);
		expect(warn).not.toHaveBeenCalled();
	});

	it("is exported by the host-free core", () => {
		expect(core.onCleanup).toBe(onCleanup);
	});
});

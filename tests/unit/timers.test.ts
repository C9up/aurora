/**
 * `interval`, `timeout` and `debounce` end with what started them: a component,
 * an effect's run, or nothing at all on the server.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as core from "../../src/core.js";
import {
	auroraRoute,
	component,
	debounce,
	effect,
	html,
	interval,
	mountLiveSession,
	on,
	onCleanup,
	render,
	renderToString,
	signal,
	timeout,
} from "../../src/index.js";
import { observerCount } from "../../src/reactive.js";
import type { AuroraResponse } from "../../src/route.js";

let host: HTMLElement;

beforeEach(() => {
	vi.useFakeTimers();
	host = document.createElement("div");
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

/** Render a component whose setup is `setup`; returns its unmount. */
function mounted(setup: () => void): () => void {
	const Page = component(() => {
		setup();
		return html`<p>x</p>`;
	});
	return render(Page(), host);
}

it("are exported by the host-free core", () => {
	expect(core.interval).toBe(interval);
	expect(core.timeout).toBe(timeout);
	expect(core.debounce).toBe(debounce);
});

describe("aurora > interval", () => {
	it("calls every ms until the component unmounts", () => {
		const tick = vi.fn();
		const unmount = mounted(() => interval(tick, 100));
		expect(tick).not.toHaveBeenCalled();
		vi.advanceTimersByTime(250);
		expect(tick).toHaveBeenCalledTimes(2);
		unmount();
		vi.advanceTimersByTime(1000);
		expect(tick).toHaveBeenCalledTimes(2);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("stopped before the component is mounted, never starts", () => {
		mounted(() => interval(() => {}, 100)());
		expect(vi.getTimerCount()).toBe(0);
	});

	it("starts again with the effect it is in, one at a time", () => {
		const every = signal(100);
		const tick = vi.fn();
		const stop = effect(() => {
			interval(tick, every());
		});
		every(1000);
		expect(vi.getTimerCount()).toBe(1);
		vi.advanceTimersByTime(999);
		expect(tick).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(tick).toHaveBeenCalledTimes(1);
		stop();
		expect(vi.getTimerCount()).toBe(0);
	});

	it("waits for a promise before calling again", async () => {
		let answer: () => void = () => {};
		const read = vi.fn(
			() =>
				new Promise<void>((resolve) => {
					answer = resolve;
				}),
		);
		const stop = interval(read, 100);
		await vi.advanceTimersByTimeAsync(500);
		expect(read).toHaveBeenCalledTimes(1);
		answer();
		await vi.advanceTimersByTimeAsync(100);
		expect(read).toHaveBeenCalledTimes(2);
		stop();
	});

	it("goes on after a call that failed, and reports the failure", async () => {
		const failures: unknown[] = [];
		const report = (reason: unknown) => failures.push(reason);
		process.on("unhandledRejection", report);
		try {
			const read = vi.fn(async () => {
				if (read.mock.calls.length === 1) throw new Error("offline");
			});
			const stop = interval(read, 100);
			await vi.advanceTimersByTimeAsync(300);
			stop();
			expect(read).toHaveBeenCalledTimes(3);
			vi.useRealTimers();
			await new Promise((resolve) => setTimeout(resolve, 5));
			expect(failures).toEqual([new Error("offline")]);
		} finally {
			process.off("unhandledRejection", report);
		}
	});

	it("stops when told, any number of times", () => {
		const tick = vi.fn();
		const stop = interval(tick, 100);
		stop();
		stop();
		vi.advanceTimersByTime(500);
		expect(tick).not.toHaveBeenCalled();
	});
});

describe("aurora > timeout", () => {
	it("calls once", () => {
		const fn = vi.fn();
		mounted(() => timeout(fn, 100));
		vi.advanceTimersByTime(1000);
		expect(fn).toHaveBeenCalledTimes(1);
	});

	it("does not call after unmount, nor once stopped", () => {
		const fn = vi.fn();
		mounted(() => timeout(fn, 100))();
		const stop = timeout(fn, 100);
		stop();
		stop();
		vi.advanceTimersByTime(1000);
		expect(fn).not.toHaveBeenCalled();
	});

	it("starts again with the effect it is in", () => {
		const text = signal("a");
		const seen: string[] = [];
		effect(() => {
			const now = text();
			timeout(() => seen.push(now), 100);
		});
		text("b");
		vi.advanceTimersByTime(1000);
		expect(seen).toEqual(["b"]);
	});
});

describe("aurora > timers > in an effect run again during a setup", () => {
	const flag = signal(false);
	const Writer = component(() => {
		flag(true);
		return html`<p>x</p>`;
	});
	beforeEach(() => flag(false));

	it("start at once when the effect is not that component's", () => {
		const fn = vi.fn();
		const stop = effect(() => {
			if (flag()) timeout(fn, 1);
		});
		Writer();
		vi.advanceTimersByTime(1);
		expect(fn).toHaveBeenCalledTimes(1);
		stop();
	});

	it("start at once when its component is mounted, and wait until it is", () => {
		const fn = vi.fn();
		const Owner = component(() => {
			effect(() => {
				if (flag()) timeout(fn, 1);
			});
			return html`<p>x</p>`;
		});
		const host = document.createElement("div");
		const owner = Owner();
		Writer();
		vi.advanceTimersByTime(1);
		expect(fn).not.toHaveBeenCalled();
		const unmount = render(owner, host);
		vi.advanceTimersByTime(1);
		expect(fn).toHaveBeenCalledTimes(1);
		flag(false);
		Writer();
		vi.advanceTimersByTime(1);
		expect(fn).toHaveBeenCalledTimes(2);
		unmount();
	});
});

describe("aurora > debounce", () => {
	it("called in a setup, waits for the mount", () => {
		const fn = vi.fn();
		const Page = component(() => {
			const save = debounce(fn, 5);
			save(1);
			save(2);
			return html`<p>x</p>`;
		});
		const page = Page();
		expect(vi.getTimerCount()).toBe(0);
		const unmount = render(page, document.createElement("div"));
		vi.advanceTimersByTime(5);
		expect(fn.mock.calls).toEqual([[2]]);
		unmount();
	});

	it("shared by components, waits for the one that calls it to mount", () => {
		const put = vi.fn();
		const draft = signal("a");
		const persist = debounce(put, 5);
		const Editor = component(() => {
			effect(() => persist(draft()));
			return html`<p>${draft}</p>`;
		});
		const shown = Editor();
		Editor();
		expect(vi.getTimerCount()).toBe(0);
		const unmount = render(shown, document.createElement("div"));
		vi.advanceTimersByTime(5);
		expect(put.mock.calls).toEqual([["a"]]);
		draft("b");
		draft("c");
		vi.advanceTimersByTime(5);
		expect(put.mock.calls).toEqual([["a"], ["c"]]);
		unmount();
	});

	it("keeps the last call when an earlier one was waiting for a mount", () => {
		const put = vi.fn();
		const persist = debounce(put, 5);
		const Page = component(() => {
			persist("setup");
			return html`<p>x</p>`;
		});
		render(html`${Page()}`, document.createElement("div"));
		const late = Page();
		persist("since");
		render(late, document.createElement("div"));
		vi.advanceTimersByTime(5);
		expect(put.mock.calls).toEqual([["since"]]);
	});

	it("cancelled before the mount, does not call", () => {
		const fn = vi.fn();
		const Page = component(() => {
			const save = debounce(fn, 5);
			save();
			save.cancel();
			return html`<p>x</p>`;
		});
		render(Page(), document.createElement("div"));
		vi.advanceTimersByTime(5);
		expect(fn).not.toHaveBeenCalled();
	});

	it("calls once, with the last arguments, after a silence", () => {
		const find = vi.fn();
		const search = debounce(find, 100);
		search("a");
		vi.advanceTimersByTime(99);
		search("ab");
		vi.advanceTimersByTime(99);
		expect(find).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(find.mock.calls).toEqual([["ab"]]);
	});

	it("cancel() forgets the waiting call, flush() makes it now", () => {
		const find = vi.fn();
		const search = debounce(find, 100);
		search("a");
		search.cancel();
		search.flush();
		vi.advanceTimersByTime(200);
		expect(find).not.toHaveBeenCalled();
		search("b");
		search.flush();
		search.flush();
		vi.advanceTimersByTime(200);
		expect(find.mock.calls).toEqual([["b"]]);
	});

	it("never calls after unmount, not even for a call made later", () => {
		const find = vi.fn();
		let search = debounce(find, 100);
		const unmount = mounted(() => {
			search = debounce(find, 100);
		});
		search("a");
		unmount();
		search("b");
		search.flush();
		vi.advanceTimersByTime(1000);
		expect(find).not.toHaveBeenCalled();
	});

	it("drops the waiting call when the effect it is in runs again", () => {
		const find = vi.fn();
		const page = signal(1);
		effect(() => {
			debounce(find, 100)(page());
		});
		page(2);
		vi.advanceTimersByTime(1000);
		expect(find.mock.calls).toEqual([[2]]);
	});

	it("flushed in an effect, subscribes it to nothing", () => {
		const other = signal(0);
		let runs = 0;
		effect(() => {
			runs++;
			const read = debounce(() => other(), 100);
			read();
			read.flush();
		});
		other(1);
		expect(runs).toBe(1);
	});
});

describe("aurora > timers > on the server", () => {
	it("start nothing while a page is turned into a string", () => {
		const fn = vi.fn();
		const start = vi.spyOn(globalThis, "setInterval");
		const once = vi.spyOn(globalThis, "setTimeout");
		const Page = component(() => {
			interval(fn, 1);
			timeout(fn, 1);
			return html`<p>${() => {
				interval(fn, 1);
				debounce(fn, 1)();
				return "x";
			}}</p>`;
		});
		renderToString(Page());
		expect(start).not.toHaveBeenCalled();
		expect(once).not.toHaveBeenCalled();
		// And the render over, they work again.
		interval(fn, 1)();
		expect(start).toHaveBeenCalledTimes(1);
	});

	it("start nothing for a page that is built and never rendered", () => {
		const Page = component(() => {
			interval(() => {}, 1);
			effect(() => {
				interval(() => {}, 1);
			});
			return html`<p>x</p>`;
		});
		Page();
		expect(vi.getTimerCount()).toBe(0);
	});

	it("start nothing when a setup calls a debounce made outside it", async () => {
		const put = vi.fn();
		const draft = signal("a");
		const persist = debounce(put, 1);
		const Editor = component((props: { fails: boolean }) => {
			persist("setup");
			effect(() => persist(draft()));
			persist.flush();
			if (props.fails) throw new Error("no");
			return html`<p>${draft}</p>`;
		});
		for (const fails of [false, true]) {
			const page = auroraRoute({ render: async () => Editor({ fails }) });
			const response: AuroraResponse = {
				status: () => response,
				header: () => response,
				send: () => {},
			};
			await page({ request: {}, response }).catch(() => {});
			if (!fails) renderToString(Editor({ fails }));
		}
		expect(vi.getTimerCount()).toBe(0);
		vi.advanceTimersByTime(10);
		expect(put).not.toHaveBeenCalled();
		// Outside a render it still works: a server may use one of its own.
		persist("later");
		vi.advanceTimersByTime(1);
		expect(put.mock.calls).toEqual([["later"]]);
	});

	it("start nothing in the slots of a live session, first or later", () => {
		const fn = vi.fn();
		const shared = debounce(fn, 1);
		const step = signal(0);
		const heard = vi.spyOn(window, "addEventListener");
		const Page = component(
			() =>
				html`<p>${() => {
					timeout(fn, 1);
					interval(fn, 1);
					shared();
					on("window", "resize", fn);
					// An effect of the slot runs again by itself, outside it.
					effect(() => {
						step();
						timeout(fn, 1);
						shared();
					});
					return step();
				}}</p>`,
		);
		const session = mountLiveSession(() => ({
			view: Page(),
			handlers: { next: () => step(step() + 1) },
		}));
		session.renderToString();
		session.dispatch("next");
		expect(session.drainPatches()).toEqual([{ slot: 0, value: "1" }]);
		session.renderToString();
		step(5);
		expect(vi.getTimerCount()).toBe(0);
		expect(heard).not.toHaveBeenCalled();
		session.dispose();
		// A handler of the session is the server's own code: there they work.
		timeout(fn, 1);
		expect(vi.getTimerCount()).toBe(1);
	});

	it("start again after a live session that could not be mounted", () => {
		const view = html`<p>${() => {
			throw new Error("no");
		}}</p>`;
		expect(() => mountLiveSession(() => ({ view }))).toThrow("no");
		timeout(() => {}, 1);
		expect(vi.getTimerCount()).toBe(1);
	});

	it("end the effects a slot made with the page, and start nothing after", () => {
		const step = signal(0);
		const ended = vi.fn();
		const page = html`<p>${() => {
			onCleanup(ended);
			effect(() => {
				step();
				timeout(() => {}, 1);
			});
			return "x";
		}}</p>`;
		expect(renderToString(page)).toContain("x");
		expect(ended).toHaveBeenCalledTimes(1);
		expect(observerCount(step)).toBe(0);
		step(1);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("start again after a render that threw", () => {
		const Page = component(() => {
			throw new Error("no");
		});
		expect(() => renderToString(html`${Page()}`)).toThrow("no");
		const fn = vi.fn();
		timeout(fn, 1);
		vi.advanceTimersByTime(1);
		expect(fn).toHaveBeenCalledTimes(1);
	});
});

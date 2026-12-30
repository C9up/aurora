/**
 * `resource()`: loads by itself, never shows an old answer over a new one, and
 * leaves nothing behind.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as core from "../../src/core.js";
import {
	component,
	countRerenders,
	effect,
	html,
	hydrate,
	type Resource,
	type ResourceOptions,
	render,
	renderToString,
	resource,
	signal,
} from "../../src/index.js";
import { sameData } from "../../src/sameData.js";

let host: HTMLElement;
let hidden = false;

beforeEach(() => {
	vi.useFakeTimers();
	hidden = false;
	vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
	host = document.createElement("div");
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

/** A loader answered by hand, call by call. */
function manual<T>() {
	const calls: Array<{
		input: unknown;
		signal: AbortSignal;
		answer(value: T): Promise<void>;
		fail(error: unknown): Promise<void>;
	}> = [];
	const load = (input: unknown, { signal }: { signal: AbortSignal }) =>
		new Promise<T>((resolve, reject) => {
			calls.push({
				input,
				signal,
				answer: async (value) => {
					resolve(value);
					await vi.advanceTimersByTimeAsync(0);
				},
				fail: async (error) => {
					reject(error);
					await vi.advanceTimersByTimeAsync(0);
				},
			});
		});
	return {
		load,
		calls,
		call(n: number) {
			const call = calls[n];
			if (call === undefined) throw new Error(`no load ${n}`);
			return call;
		},
	};
}

/** Mount a component holding a resource made by `make`. */
function mounted<T>(make: () => Resource<T>) {
	let made: Resource<T> | undefined;
	const Page = component(() => {
		const res = make();
		made = res;
		return html`<p>${() => JSON.stringify(res.data())}</p>`;
	});
	const unmount = render(Page(), host);
	if (made === undefined) throw new Error("not made");
	return { res: made, unmount };
}

describe("aurora > resource", () => {
	it("is exported by the host-free core", () => {
		expect(core.resource).toBe(resource);
	});

	it("loads at mount, and says where it is", async () => {
		const api = manual<string>();
		const { res } = mounted(() => resource((c) => api.load(null, c)));
		expect([res.data(), res.error(), res.loading()]).toEqual([
			null,
			null,
			true,
		]);
		await api.call(0).answer("a");
		expect([res.data(), res.error(), res.loading()]).toEqual([
			"a",
			null,
			false,
		]);
		expect(host.textContent).toBe('"a"');
		expect(vi.getTimerCount()).toBe(0);
	});

	it("loads again when its source changes; an old answer never wins", async () => {
		const api = manual<string>();
		const id = signal(1);
		const { res } = mounted(() => resource(() => id(), api.load));
		id(2);
		expect(api.calls.map((c) => c.input)).toEqual([1, 2]);
		expect(api.call(0).signal.aborted).toBe(true);
		await api.call(1).answer("two");
		await api.call(0).answer("one");
		expect(res.data()).toBe("two");
		expect(res.loading()).toBe(false);
	});

	it("an aborted load that rejects is not an error", async () => {
		const api = manual<string>();
		const id = signal(1);
		const { res } = mounted(() => resource(() => id(), api.load));
		id(2);
		await api.call(0).fail(new DOMException("x", "AbortError"));
		expect(res.error()).toBeNull();
		expect(res.loading()).toBe(true);
	});

	it("does not follow what the loader reads, only the source", () => {
		const other = signal(0);
		const load = vi.fn(async () => other());
		mounted(() => resource(load));
		other(1);
		expect(load).toHaveBeenCalledTimes(1);
	});

	it("does not load again for an input that says the same", () => {
		const api = manual<string>();
		const text = signal("a");
		mounted(() => resource(() => ({ text: text().trim() }), api.load));
		text("a ");
		expect(api.calls).toHaveLength(1);
		text("b");
		expect(api.calls).toHaveLength(2);
	});

	it.each([null, undefined, false] as const)("%s pauses it", async (paused) => {
		const api = manual<string>();
		const input = signal<string | null | undefined | false>("a");
		const { res } = mounted(() =>
			resource(() => input(), api.load, { every: 100 }),
		);
		await api.call(0).answer("A");
		await vi.advanceTimersByTimeAsync(100);
		expect(api.calls).toHaveLength(2);
		input(paused);
		expect(api.call(1).signal.aborted).toBe(true);
		await res.reload();
		await vi.advanceTimersByTimeAsync(1000);
		expect(api.calls).toHaveLength(2);
		expect([res.data(), res.loading()]).toEqual(["A", false]);
		input("a");
		expect(api.calls).toHaveLength(3);
	});

	it("0 and an empty text are inputs", () => {
		const api = manual<string>();
		const input = signal<string | number>("");
		mounted(() => resource(() => input(), api.load));
		input(0);
		expect(api.calls.map((c) => c.input)).toEqual(["", 0]);
	});

	it("keeps the data when a load fails, and forgets the error after", async () => {
		const api = manual<string>();
		const { res } = mounted(() => resource((c) => api.load(null, c)));
		await api.call(0).answer("a");
		const again = res.reload();
		expect(res.loading()).toBe(true);
		const failure = new Error("offline");
		await api.call(1).fail(failure);
		await again;
		expect([res.data(), res.error(), res.loading()]).toEqual([
			"a",
			failure,
			false,
		]);
		void res.reload();
		await api.call(2).answer("b");
		expect([res.data(), res.error()]).toEqual(["b", null]);
	});

	it("a loader that throws at once is an error too", async () => {
		const { res } = mounted(() =>
			resource((): Promise<string> => {
				throw new Error("no");
			}),
		);
		await vi.advanceTimersByTimeAsync(0);
		expect(res.error()).toEqual(new Error("no"));
		expect(res.loading()).toBe(false);
	});

	describe("every", () => {
		it("waits for the last load to end, and shows no loading", async () => {
			const api = manual<string>();
			const { res } = mounted(() =>
				resource((c) => api.load(null, c), { every: 100 }),
			);
			await vi.advanceTimersByTimeAsync(1000);
			expect(api.calls).toHaveLength(1);
			await api.call(0).answer("a");
			await vi.advanceTimersByTimeAsync(99);
			expect(api.calls).toHaveLength(1);
			await vi.advanceTimersByTimeAsync(1);
			expect(api.calls).toHaveLength(2);
			expect(res.loading()).toBe(false);
			// A failure does not end it.
			await api.call(1).fail(new Error("x"));
			await vi.advanceTimersByTimeAsync(100);
			expect(api.calls).toHaveLength(3);
		});

		it("is asked after each load when it is a function", async () => {
			const api = manual<{ done: boolean }>();
			mounted(() =>
				resource((c) => api.load(null, c), {
					every: (job) => (job?.done ? null : 100),
				}),
			);
			await api.call(0).answer({ done: false });
			await vi.advanceTimersByTimeAsync(100);
			await api.call(1).answer({ done: true });
			await vi.advanceTimersByTimeAsync(10_000);
			expect(api.calls).toHaveLength(2);
		});

		it("starts over from a reload, never twice at once", async () => {
			const api = manual<string>();
			const { res } = mounted(() =>
				resource((c) => api.load(null, c), { every: 100 }),
			);
			await api.call(0).answer("a");
			await vi.advanceTimersByTimeAsync(60);
			void res.reload();
			await api.call(1).answer("b");
			await vi.advanceTimersByTimeAsync(60);
			expect(api.calls).toHaveLength(2);
			await vi.advanceTimersByTimeAsync(40);
			expect(api.calls).toHaveLength(3);
			expect(vi.getTimerCount()).toBe(0);
		});

		it("waits while the page is hidden, and loads when it is back", async () => {
			const api = manual<string>();
			mounted(() => resource((c) => api.load(null, c), { every: 100 }));
			await api.call(0).answer("a");
			const show = (shown: boolean) => {
				hidden = !shown;
				document.dispatchEvent(new Event("visibilitychange"));
			};
			show(false);
			await vi.advanceTimersByTimeAsync(10_000);
			expect(api.calls).toHaveLength(1);
			show(true);
			expect(api.calls).toHaveLength(2);
			await api.call(1).answer("a");
			// Hidden and back before it is due: nothing to catch up.
			show(false);
			show(true);
			expect(api.calls).toHaveLength(2);
		});
	});

	it.each([Number.POSITIVE_INFINITY, () => Number.NaN])(
		"a delay that is no number of ms is no refresh, and is reported",
		async (every) => {
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			Reflect.set(globalThis, "__AURORA_DEV__", true);
			const load = vi.fn(async () => 1);
			const { unmount } = mounted(() => resource(load, { every }));
			await vi.advanceTimersByTimeAsync(50);
			Reflect.deleteProperty(globalThis, "__AURORA_DEV__");
			expect(load).toHaveBeenCalledTimes(1);
			expect(warn).toHaveBeenCalledTimes(1);
			unmount();
		},
	);

	it("a delay too long for a timer is not one of 0", async () => {
		const wait = vi.spyOn(globalThis, "setTimeout");
		const { unmount } = mounted(() =>
			resource(async () => 1, { every: 2 ** 40 }),
		);
		await vi.advanceTimersByTimeAsync(0);
		expect(wait.mock.calls.map((call) => call[1])).toContain(2 ** 31 - 1);
		unmount();
	});

	it("a reload another replaces resolves with that one", async () => {
		const { call, load } = manual<string>();
		const { res, unmount } = mounted(() => resource(() => 1, load));
		let ended = 0;
		void res.reload().then(() => ended++);
		void res.reload().then(() => ended++);
		await call(1).answer("old");
		expect([ended, res.data()]).toEqual([0, null]);
		await call(2).answer("new");
		expect([ended, res.data()]).toEqual([2, "new"]);
		unmount();
	});

	it("a reload resolves when the source pauses or the component goes", async () => {
		const { load } = manual<string>();
		const on = signal(true);
		const { res, unmount } = mounted(() => resource(on, load));
		const paused = res.reload();
		on(false);
		await paused;
		on(true);
		const gone = res.reload();
		unmount();
		await gone;
		await res.reload();
	});

	it("data that cannot be compared is new data", async () => {
		// A child that knows its parent. `toJSON` for the page that shows it.
		const tree = () => {
			const node: { self?: unknown } = {};
			const toJSON = () => "tree";
			Object.defineProperty(node, "toJSON", { value: toJSON });
			node.self = node;
			return node;
		};
		const { res, unmount } = mounted(() =>
			resource(async () => tree(), { initial: tree() }),
		);
		const before = res.data();
		await res.reload();
		expect(res.data()).not.toBe(before);
		expect([res.loading(), res.error()]).toEqual([false, null]);
		unmount();
	});

	it("a comparison that throws is an error like another", async () => {
		const broken = new Error("equals");
		const { res, unmount } = mounted(() =>
			resource(async () => 2, {
				initial: 1,
				equals: () => {
					throw broken;
				},
			}),
		);
		await res.reload();
		expect([res.loading(), res.error()]).toEqual([false, broken]);
		unmount();
	});

	it("equal data re-runs nothing that reads it", async () => {
		const api = manual<Array<{ id: number }>>();
		mounted(() => resource((c) => api.load(null, c), { every: 100 }));
		await api.call(0).answer([{ id: 1 }]);
		const counter = countRerenders();
		await vi.advanceTimersByTimeAsync(100);
		await api.call(1).answer([{ id: 1 }]);
		const quiet = counter.counts();
		await vi.advanceTimersByTimeAsync(100);
		await api.call(2).answer([{ id: 2 }]);
		const changed = counter.counts();
		counter.stop();
		expect(Object.values(quiet).every((n) => n === 0)).toBe(true);
		// The slot, and the effect that runs it.
		expect(changed).toEqual({ ...quiet, slot: 1, effect: 1 });
	});

	it("takes the comparison it is given", async () => {
		const api = manual<{ id: number; at: number }>();
		const { res } = mounted(() =>
			resource((c) => api.load(null, c), { equals: (a, b) => a.id === b.id }),
		);
		const first = { id: 1, at: 1 };
		await api.call(0).answer(first);
		void res.reload();
		await api.call(1).answer({ id: 1, at: 2 });
		expect(res.data()).toBe(first);
	});

	describe("initial", () => {
		it("is shown by both sides, with no first load after hydration", async () => {
			const api = manual<string[]>();
			const id = signal(1);
			const Page = component((props: { rows: string[] }) => {
				const rows = resource(() => id(), api.load, {
					initial: props.rows,
					every: 100,
				});
				return html`<p>${() => rows.data().join()}</p>`;
			});
			host.innerHTML = renderToString(Page({ rows: ["a", "b"] }));
			expect(host.textContent).toContain("a,b");
			hydrate(host, () => Page({ rows: ["a", "b"] }));
			await vi.advanceTimersByTimeAsync(99);
			expect(api.calls).toHaveLength(0);
			await vi.advanceTimersByTimeAsync(1);
			expect(api.calls).toHaveLength(1);
			id(2);
			await api.call(1).answer(["c"]);
			expect(host.textContent).toContain("c");
		});

		it("undefined is no data: the first load is made", () => {
			const api = manual<string>();
			const options: ResourceOptions<string> = { initial: undefined };
			mounted(() => resource((c) => api.load(null, c), options));
			expect(api.calls).toHaveLength(1);
		});
	});

	it("unmounted, aborts, stops and writes nothing more", async () => {
		const api = manual<string>();
		const { res, unmount } = mounted(() =>
			resource((c) => api.load(null, c), { every: 100 }),
		);
		await api.call(0).answer("a");
		await vi.advanceTimersByTimeAsync(100);
		unmount();
		expect(api.call(1).signal.aborted).toBe(true);
		await api.call(1).answer("b");
		await res.reload();
		await vi.advanceTimersByTimeAsync(1000);
		expect(res.data()).toBe("a");
		expect(api.calls).toHaveLength(2);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("can be reloaded or paused by what reads its data", async () => {
		const api = manual<number>();
		const on = signal(true);
		const { res } = mounted(() => {
			const res = resource(() => on(), api.load, { every: 100 });
			effect(() => {
				if (res.data() === 1) void res.reload();
				if (res.data() === 2) on(false);
			});
			return res;
		});
		await api.call(0).answer(1);
		expect(api.calls).toHaveLength(2);
		expect(vi.getTimerCount()).toBe(0);
		await api.call(1).answer(2);
		await vi.advanceTimersByTimeAsync(1000);
		expect(api.calls).toHaveLength(2);
		expect(res.loading()).toBe(false);
	});

	it("loads nothing on the server", async () => {
		const load = vi.fn(async () => "x");
		const Page = component(() => {
			const res = resource(load, { every: 1 });
			return html`<p>${() => {
				resource(load);
				return res.data();
			}}</p>`;
		});
		renderToString(Page());
		await vi.advanceTimersByTimeAsync(10);
		expect(load).not.toHaveBeenCalled();
	});
});

describe("aurora > sameData", () => {
	it.each([
		[{ a: [1, { b: null }] }, { a: [1, { b: null }] }, true],
		[{ a: 1, b: 2 }, { b: 2, a: 1 }, true],
		[{ a: undefined }, { b: undefined }, false],
		[{ a: 1 }, { a: 1, b: 2 }, false],
		[[1, 2], [2, 1], false],
		[[], {}, false],
		[null, {}, false],
		[Number.NaN, Number.NaN, true],
		[new Date(1), new Date(1), true],
		[new Date(1), new Date(2), false],
		[new Map(), new Map(), false],
		[new Blob(["a"]), new Blob(["b"]), false],
	])("%o and %o: %s", (a, b, same) => {
		expect(sameData(a, b)).toBe(same);
	});
});

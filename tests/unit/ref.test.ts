/**
 * `ref=${…}` hands a component the element its template made: filled before any
 * `onMount`, empty again once the element is gone, never in the markup.
 */
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as core from "../../src/core.js";
import {
	component,
	each,
	effect,
	html,
	hydrate,
	memo,
	onMount,
	type Ref,
	ref,
	render,
	renderToString,
	signal,
} from "../../src/index.js";
import { mountLiveSession } from "../../src/liveSession.js";

setFlagsFromString("--expose-gc");
const gc: () => void = runInNewContext("gc");

let host: HTMLElement;

beforeEach(() => {
	host = document.createElement("div");
	document.body.append(host);
});

afterEach(() => {
	vi.restoreAllMocks();
	document.body.innerHTML = "";
});

describe("aurora > ref", () => {
	it("holds the element before onMount runs, and null once disposed", () => {
		const field = ref<HTMLInputElement>();
		const seen: unknown[] = [];
		const Page = component(() => {
			onMount(() => {
				seen.push(field()?.isConnected, field()?.tagName);
			});
			return html`<input ref=${field}>`;
		});
		expect(field()).toBeNull();
		const dispose = render(Page(), host);
		expect(seen).toEqual([true, "INPUT"]);
		expect(field()).toBe(host.querySelector("input"));
		expect(host.innerHTML).not.toContain("ref");
		dispose();
		expect(field()).toBeNull();
	});

	it("is exported by the host-free entry too", () => {
		expect(core.ref).toBe(ref);
	});

	it("runs an effect again when a slot brings the element and takes it away", () => {
		const box = ref<HTMLElement>();
		const open = signal(false);
		const seen: Array<string | null> = [];
		const stop = effect(() => {
			seen.push(box()?.id ?? null);
		});
		render(
			html`<p>${() => (open() ? html`<b id="b" ref=${box}></b>` : null)}</p>`,
			host,
		);
		expect(seen).toEqual([null]);
		open(true);
		expect(seen).toEqual([null, "b"]);
		open(false);
		expect(seen).toEqual([null, "b", null]);
		stop();
	});

	it("runs an effect that reads two refs once when both arrive", () => {
		const a = ref<HTMLElement>();
		const b = ref<HTMLElement>();
		const seen: boolean[] = [];
		effect(() => {
			seen.push(a() !== null && b() !== null);
		});
		render(html`<i ref=${a}></i><b ref=${b}></b>`, host);
		expect(seen).toEqual([false, true]);
	});

	it("lets a parent's onMount see an element in a nested slot, component or row", () => {
		const inSlot = ref<HTMLElement>();
		const inChild = ref<HTMLElement>();
		const inRow = ref<HTMLElement>();
		const seen: unknown[] = [];
		const Child = component((props: { target: Ref<HTMLElement> }) => {
			return html`<em ref=${props.target}></em>`;
		});
		const Page = component(() => {
			onMount(() => {
				seen.push(inSlot()?.tagName, inChild()?.tagName, inRow()?.tagName);
			});
			return html`<div>
				${() => html`<b ref=${inSlot}></b>`}
				${Child({ target: inChild })}
				${each(
					[1],
					(n) => n,
					() => html`<i ref=${inRow}></i>`,
				)}
			</div>`;
		});
		render(Page(), host);
		expect(seen).toEqual(["B", "EM", "I"]);
	});

	it("calls a function with the element, untracked, and its teardown at the end", () => {
		const log: string[] = [];
		const read = signal(0);
		const open = signal(true);
		const bind = (el: HTMLElement) => {
			log.push(`in ${el.isConnected} ${read()}`);
			return () => log.push("out");
		};
		render(html`${() => (open() ? html`<b ref=${bind}></b>` : null)}`, host);
		read(1);
		expect(log).toEqual(["in true 0"]);
		open(false);
		expect(log).toEqual(["in true 0", "out"]);
	});

	it("ends with the element the effects a function made", () => {
		const n = signal(0);
		const seen: number[] = [];
		const dispose = render(
			html`<b ref=${() => {
				effect(() => {
					seen.push(n());
				});
			}}></b>`,
			host,
		);
		n(1);
		dispose();
		n(2);
		expect(seen).toEqual([0, 1]);
	});

	it("gives each row of a list its own element, through a function", () => {
		const items = signal(["a", "b"]);
		const rows = new Map<string, HTMLElement>();
		render(
			html`<ul>${each(
				items,
				(id) => id,
				(id) =>
					html`<li ref=${(el: HTMLElement) => {
						const key = id();
						el.dataset.key = key;
						rows.set(key, el);
						return () => rows.delete(key);
					}}></li>`,
			)}</ul>`,
			host,
		);
		expect([...rows.keys()]).toEqual(["a", "b"]);
		items(["b", "c"]);
		expect([...rows.keys()].sort()).toEqual(["b", "c"]);
		expect(rows.get("c")?.isConnected).toBe(true);
	});

	it("keeps the newer element when the one it replaced goes last", () => {
		const box = ref<HTMLElement>();
		const first = render(html`<b ref=${box}></b>`, host);
		render(html`<i ref=${box}></i>`, host);
		first();
		expect(box()?.tagName).toBe("I");
	});

	it("does not fill a ref for a tree disposed before it was filled", () => {
		const box = ref<HTMLElement>();
		const open = signal(true);
		const Page = component(() => {
			onMount(() => {
				open(false);
			});
			return html`${() => (open() ? html`<b ref=${box}></b>` : null)}`;
		});
		render(Page(), host);
		expect(host.querySelector("b")).toBeNull();
		expect(box()).toBeNull();
	});

	it("mounts the rest when a function throws", () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const box = ref<HTMLElement>();
		render(
			html`<b ref=${() => {
				throw new Error("no");
			}}></b><i ref=${box}></i>`,
			host,
		);
		expect(error).toHaveBeenCalledOnce();
		expect(box()?.tagName).toBe("I");
	});

	it("binds nothing for null, and warns about what is not a ref", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		render(html`<b ref=${null}></b><b ref=${undefined}></b>`, host);
		expect(warn).not.toHaveBeenCalled();
		render(html`<b ref=${"box"}></b>`, host);
		expect(warn).toHaveBeenCalledOnce();
		render(html`<b ref=${memo(() => null)}></b>`, host);
		expect(warn).toHaveBeenCalledTimes(2);
		expect(host.innerHTML).not.toContain("ref=");
	});

	it("leaves a static ref attribute, and one with text around the slot, alone", () => {
		const view = html`<b ref="x"></b><i ref="a-${"b"}"></i>`;
		render(view, host);
		expect(host.querySelector("b")?.getAttribute("ref")).toBe("x");
		expect(host.querySelector("i")?.getAttribute("ref")).toBe("a-b");
		const out = renderToString(view);
		expect(out).toContain('ref="x"');
		expect(out).toContain('ref="a-b"');
	});
});

describe("aurora > ref > server", () => {
	it("writes nothing and calls nothing, however it is quoted", () => {
		const box = ref<HTMLElement>();
		const called = vi.fn();
		const views = [
			() => html`<b ref=${box} id="x"></b>`,
			() => html`<b ref="${called}" id="x"></b>`,
			() => html`<b ref='${called}' id="x"></b>`,
			() => html`<b ref = ${called} id="x"></b>`,
			() => html`<b id="x" ref=${called}></b>`,
			// No plan: the slot-by-slot reader.
			() => html`<b motion=${null} ref=${called} id="x"></b>`,
		];
		for (const view of views) {
			// Twice: the second render follows the plan the first one made.
			for (let i = 0; i < 2; i++) {
				expect(renderToString(view())).toBe('<b id="x"></b>');
			}
		}
		expect(called).not.toHaveBeenCalled();
		expect(box()).toBeNull();
	});

	it("is filled with the server's element at hydration, without a warning", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const box = ref<HTMLElement>();
		const inSlot = ref<HTMLElement>();
		const inRow = ref<HTMLElement>();
		const called = vi.fn();
		const seen: unknown[] = [];
		const Page = component(() => {
			onMount(() => {
				seen.push(box(), inSlot(), inRow());
			});
			return html`<div ref=${box}>${() => html`<b ref=${inSlot}></b>`}<ul>${each(
				[1],
				(n) => n,
				() => html`<li ref=${inRow}></li>`,
			)}</ul><i ref=${called}></i></div>`;
		});
		host.innerHTML = renderToString(Page());
		const find = (tag: string) => host.querySelector(tag);
		const nodes = [find("div"), find("b"), find("li")];
		const dispose = hydrate(host, Page);
		expect(nodes).not.toContain(null);
		expect(seen).toEqual(nodes);
		expect(seen[0]).toBe(nodes[0]);
		expect(seen[1]).toBe(nodes[1]);
		expect(seen[2]).toBe(nodes[2]);
		expect(called).toHaveBeenCalledExactlyOnceWith(find("i"));
		expect(warn).not.toHaveBeenCalled();
		expect(error).not.toHaveBeenCalled();
		dispose();
		expect([box(), inSlot(), inRow()]).toEqual([null, null, null]);
	});

	it("is neither called nor sent by a live session", async () => {
		const box = ref<object>();
		const called = vi.fn();
		const n = signal(0);
		const session = mountLiveSession(() => ({
			view: html`<b ref=${box}></b><i ref=${called}>${n}</i>`,
			handlers: {},
		}));
		const patches: unknown[] = [];
		session.onPatch((patch) => patches.push(patch));
		n(1);
		await Promise.resolve();
		await Promise.resolve();
		expect(called).not.toHaveBeenCalled();
		expect(patches).toEqual([[{ slot: 2, value: "1" }]]);
	});
});

/** Its own frame, so no local of the test keeps the element alive. */
function mountAndDispose(box: Ref<HTMLElement>, gone: WeakRef<object>[]): void {
	const dispose = render(
		html`<section><b ref=${box}></b><i ref=${(el: HTMLElement) => {
			gone.push(new WeakRef(el));
		}}></i></section>`,
		host,
	);
	const el = box();
	if (el !== null) gone.push(new WeakRef(el));
	dispose();
}

describe("aurora > ref > memory", () => {
	it("lets go of a disposed element while the ref is still held", async () => {
		const box = ref<HTMLElement>();
		const gone: WeakRef<object>[] = [];
		mountAndDispose(box, gone);
		expect(gone).toHaveLength(2);
		for (let i = 0; i < 3; i++) {
			await new Promise((resolve) => setTimeout(resolve, 5));
			gc();
		}
		expect(gone.map((held) => held.deref())).toEqual([undefined, undefined]);
		expect(box()).toBeNull();
	});
});

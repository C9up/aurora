/**
 * What is taken out while a tree mounts, and what an unmount that meets an
 * error still does: the same on a fresh render and on a hydrated one.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	batch,
	component,
	each,
	effect,
	html,
	hydrate,
	onMount,
	onUnmount,
	ref,
	render,
	renderToString,
	signal,
	type TemplateResult,
} from "../../src/index.js";

let host: HTMLElement;

beforeEach(() => {
	host = document.createElement("div");
	document.body.append(host);
});

afterEach(() => {
	host.remove();
	vi.restoreAllMocks();
});

type Mount = (page: () => TemplateResult) => () => void;

const mounts: Array<[string, Mount]> = [
	["rendered", (page) => render(page(), host)],
	[
		"hydrated",
		(page) => {
			host.innerHTML = renderToString(page());
			return hydrate(host, page);
		},
	],
];

/** A component that logs when it mounts and when what it mounted ends. */
function logged(log: string[], name: string) {
	return component(() => {
		onMount(() => {
			log.push(`${name} mount`);
			return () => log.push(`${name} unmount`);
		});
		return html`<p>${name}</p>`;
	});
}

describe.each(mounts)("aurora > unmount > %s", (_, mount) => {
	it("does not mount what a ref being filled took out of a slot", () => {
		const log: string[] = [];
		const Loading = logged(log, "Loading");
		const Real = logged(log, "Real");
		const Page = component(() => {
			const box = ref<HTMLElement>();
			return html`<div ref=${box}></div>${() => (box() === null ? Loading() : Real())}`;
		});
		const dispose = mount(() => Page());
		expect(log).toEqual(["Real mount"]);
		dispose();
		expect(log).toEqual(["Real mount", "Real unmount"]);
	});

	it("does not mount a row a ref being filled took out", () => {
		const log: string[] = [];
		const Row = component((props: { id: number }) => {
			onMount(() => {
				log.push(`${props.id} mount`);
				return () => log.push(`${props.id} unmount`);
			});
			return html`<li>${props.id}</li>`;
		});
		const Page = component(() => {
			const box = ref<HTMLElement>();
			const rows = signal([1]);
			effect(() => {
				if (box() !== null) rows([2]);
			});
			return html`<ul ref=${box}>${each(
				rows,
				(id) => id,
				(id) => Row({ id: id() }),
			)}</ul>`;
		});
		const dispose = mount(() => Page());
		expect(host.textContent?.trim()).toBe("2");
		expect(log).toEqual(["2 mount"]);
		dispose();
		expect(log).toEqual(["2 mount", "2 unmount"]);
	});

	it("ends what an onMount started when that same hook took it out", () => {
		const log: string[] = [];
		const shown = signal(true);
		const Closing = component(() => {
			onMount(() => {
				shown(false);
				log.push("first");
				return () => log.push("first ends");
			});
			onMount(() => {
				log.push("second");
			});
			return html`<p>closing</p>`;
		});
		const Page = component(
			() => html`<div>${() => (shown() ? Closing() : "closed")}</div>`,
		);
		const dispose = mount(() => Page());
		expect(host.textContent).toBe("closed");
		expect(log).toEqual(["first", "first ends"]);
		dispose();
		expect(log).toEqual(["first", "first ends"]);
	});

	it("mounts nothing while it unmounts", () => {
		const log: string[] = [];
		const Full = logged(log, "Full");
		const Empty = logged(log, "Empty");
		const Page = component(() => {
			const box = ref<HTMLElement>();
			return html`<div ref=${box}></div>${() => (box() ? Full() : Empty())}`;
		});
		const dispose = mount(() => Page());
		log.length = 0;
		dispose();
		expect(log).toEqual(["Full unmount"]);
	});

	it.each(["ref", "onMount", "onUnmount"])(
		"goes on when the teardown of %s throws",
		(from) => {
			const logs = vi.spyOn(console, "error").mockImplementation(() => {});
			const fail = () => {
				throw new Error("broken teardown");
			};
			const count = signal(0);
			let runs = 0;
			let last = 0;
			const Broken = component(() => {
				if (from === "onMount") onMount(() => fail);
				if (from === "onUnmount") onUnmount(fail);
				return html`<i ref=${from === "ref" ? () => fail : null}></i>`;
			});
			const After = component(() => {
				onUnmount(() => last++);
				return html`<b>${() => {
					runs++;
					return count();
				}}</b>`;
			});
			const page = component(() => html`${Broken()}${After()}`);
			const dispose = mount(() => page());
			dispose();
			expect(logs).toHaveBeenCalledTimes(1);
			expect(last).toBe(1);
			runs = 0;
			count(1);
			expect(runs).toBe(0);
		},
	);

	it("replaces a slot's content whose teardown throws", () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const open = signal(true);
		const Broken = component(() => {
			onUnmount(() => {
				throw new Error("broken teardown");
			});
			return html`<p>open</p>`;
		});
		const Page = component(
			() => html`<div>${() => (open() ? Broken() : html`<p>shut</p>`)}</div>`,
		);
		const dispose = mount(() => Page());
		open(false);
		expect(host.textContent).toBe("shut");
		dispose();
	});

	it("still lets an outside effect see the ref emptied", () => {
		const box = ref<HTMLElement>();
		const seen: boolean[] = [];
		const stop = effect(() => {
			seen.push(box() !== null);
		});
		const Page = component(() => html`<div ref=${box}></div>`);
		const dispose = mount(() => Page());
		batch(() => dispose());
		stop();
		expect(seen).toEqual([false, true, false]);
	});
});

describe("aurora > unmount > rendered nodes", () => {
	it("leave the page when a teardown throws", () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const Page = component(() => {
			onUnmount(() => {
				throw new Error("broken teardown");
			});
			return html`<p>here</p>`;
		});
		render(Page(), host)();
		expect(host.innerHTML).toBe("");
	});
});

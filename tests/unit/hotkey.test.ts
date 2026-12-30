import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	component,
	type HotkeyOptions,
	hotkey,
	html,
	render,
} from "../../src/index.js";

let host: HTMLElement;
const stops: Array<() => void> = [];

beforeEach(() => {
	host = document.createElement("div");
	document.body.appendChild(host);
});

afterEach(() => {
	for (const stop of stops.splice(0)) stop();
	host.remove();
	Reflect.deleteProperty(globalThis, "__AURORA_DEV__");
	vi.restoreAllMocks();
});

function press(
	key: string,
	init: KeyboardEventInit = {},
	target: EventTarget = document.body,
): KeyboardEvent {
	const event = new KeyboardEvent("keydown", {
		key,
		bubbles: true,
		cancelable: true,
		composed: true,
		...init,
	});
	target.dispatchEvent(event);
	return event;
}

/** Does `keys` fire for this press? */
function fires(
	keys: string | string[],
	key: string,
	init?: KeyboardEventInit,
	options?: HotkeyOptions,
	target?: EventTarget,
): boolean {
	const fn = vi.fn();
	const stop = hotkey(keys, fn, options);
	press(key, init, target);
	stop();
	return fn.mock.calls.length === 1;
}

describe("aurora > hotkey", () => {
	it("stops with the component, and keeps the browser out of it", () => {
		const open = vi.fn();
		const Page = component(() => {
			hotkey("mod+k", open);
			return html`<p>x</p>`;
		});
		const unmount = render(Page(), host);
		const event = press("k", { ctrlKey: true });
		expect(open.mock.calls).toEqual([[event]]);
		expect(event.defaultPrevented).toBe(true);
		unmount();
		press("k", { ctrlKey: true });
		expect(open).toHaveBeenCalledTimes(1);
	});

	it("prevents nothing when told, nor for another key", () => {
		stops.push(hotkey("mod+k", () => {}, { prevent: false }));
		expect(press("k", { ctrlKey: true }).defaultPrevented).toBe(false);
		stops.push(hotkey("mod+j", () => {}));
		expect(press("k", { ctrlKey: true }).defaultPrevented).toBe(false);
	});

	it("wants exactly the keys written", () => {
		expect(fires("mod+k", "k", { ctrlKey: true })).toBe(true);
		expect(fires("Ctrl + K", "k", { ctrlKey: true })).toBe(true);
		expect(fires("mod+k", "k")).toBe(false);
		expect(fires("mod+k", "k", { metaKey: true })).toBe(false);
		expect(fires("mod+k", "K", { ctrlKey: true, shiftKey: true })).toBe(false);
		expect(fires("mod+shift+k", "K", { ctrlKey: true, shiftKey: true })).toBe(
			true,
		);
		expect(fires("k", "k", { altKey: true })).toBe(false);
	});

	it("mod is Cmd on a Mac", async () => {
		vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
		vi.resetModules();
		const mac = await import("../../src/hotkey.js");
		const fn = vi.fn();
		stops.push(mac.hotkey("mod+k", fn));
		press("k", { ctrlKey: true });
		expect(fn).not.toHaveBeenCalled();
		press("k", { metaKey: true });
		expect(fn).toHaveBeenCalledTimes(1);
	});

	it("takes several combinations, and named keys", () => {
		expect(fires(["/", "mod+f"], "/")).toBe(true);
		expect(fires(["/", "mod+f"], "f", { ctrlKey: true })).toBe(true);
		expect(fires("escape", "Escape")).toBe(true);
		expect(fires("space", " ")).toBe(true);
		expect(fires("down", "ArrowDown")).toBe(true);
		expect(fires("f2", "F2")).toBe(true);
		expect(fires("mod+plus", "+", { ctrlKey: true })).toBe(true);
	});

	it("a sign does not care how the keyboard types it", () => {
		expect(fires("?", "?", { shiftKey: true })).toBe(true);
		expect(fires("?", "?")).toBe(true);
	});

	it("a sign typed with AltGr, or with Option on a Mac, is that sign", async () => {
		const altGr = { ctrlKey: true, altKey: true, modifierAltGraph: true };
		expect(fires("@", "@", altGr)).toBe(true);
		expect(fires("@", "@", { ctrlKey: true, altKey: true })).toBe(false);
		// Typed in a field, it is a character: not Ctrl+@.
		expect(fires("ctrl+@", "@", altGr)).toBe(false);
		expect(fires("@", "@", { altKey: true })).toBe(false);
		vi.spyOn(navigator, "platform", "get").mockReturnValue("MacIntel");
		vi.resetModules();
		const mac = await import("../../src/hotkey.js");
		const fn = vi.fn();
		stops.push(mac.hotkey("[", fn));
		press("[", { altKey: true, shiftKey: true });
		expect(fn).toHaveBeenCalledTimes(1);
	});

	it("a digit alone is the one typed, whatever key types it", () => {
		// A French keyboard: `-` and, with Shift, `6`.
		const key = { code: "Digit6" };
		expect(fires("6", "-", key)).toBe(false);
		expect(fires("-", "-", key)).toBe(true);
		expect(fires("6", "6", { ...key, shiftKey: true })).toBe(true);
		expect(fires("shift+6", "^", { ...key, shiftKey: true })).toBe(true);
	});

	it("finds a key by its place when what it types says nothing", () => {
		const ctrl = { ctrlKey: true };
		expect(fires("mod+k", "л", { ...ctrl, code: "KeyK" })).toBe(true);
		expect(fires("alt+k", "˚", { altKey: true, code: "KeyK" })).toBe(true);
		expect(fires("mod+1", "&", { ...ctrl, code: "Digit1" })).toBe(true);
		expect(fires("k", "л", { code: "KeyK" })).toBe(true);
		// Where Q is on another layout, A is typed: the letter wins.
		expect(fires("q", "a", { code: "KeyQ" })).toBe(false);
		expect(fires("mod+q", "a", { ...ctrl, code: "KeyQ" })).toBe(false);
		// AltGr+E types €.
		expect(
			fires("ctrl+alt+e", "€", {
				...ctrl,
				altKey: true,
				code: "KeyE",
				modifierAltGraph: true,
			}),
		).toBe(false);
	});

	describe("while typing", () => {
		function field(markup: string): Element {
			host.innerHTML = markup;
			const el = host.firstElementChild;
			if (el === null) throw new Error("no field");
			return el;
		}

		it.each(["<input>", "<textarea></textarea>", "<select></select>"])(
			"%s keeps its characters",
			(markup) => {
				const el = field(markup);
				expect(fires("/", "/", {}, {}, el)).toBe(false);
				expect(fires("shift+k", "K", { shiftKey: true }, {}, el)).toBe(false);
				expect(fires("mod+k", "k", { ctrlKey: true }, {}, el)).toBe(true);
				expect(fires("/", "/", {}, { typing: true }, el)).toBe(true);
			},
		);

		it("a button or a checkbox is not a field", () => {
			expect(fires("/", "/", {}, {}, field("<button>x</button>"))).toBe(true);
			expect(fires("/", "/", {}, {}, field('<input type="checkbox">'))).toBe(
				true,
			);
		});

		it("sees the field inside a shadow root", () => {
			const root = field("<div></div>").attachShadow({ mode: "open" });
			root.innerHTML = "<input>";
			const inner = root.firstElementChild;
			if (inner === null) throw new Error("no field");
			expect(fires("/", "/", {}, {}, inner)).toBe(false);
		});

		it("not while composing, nor again while held, unless told", () => {
			const ctrl = { ctrlKey: true };
			expect(fires("mod+k", "k", { ...ctrl, isComposing: true })).toBe(false);
			expect(
				fires(
					"mod+k",
					"k",
					{ ...ctrl, isComposing: true },
					{ composing: true },
				),
			).toBe(true);
			expect(fires("mod+k", "k", { ...ctrl, repeat: true })).toBe(false);
			expect(
				fires("mod+k", "k", { ...ctrl, repeat: true }, { repeat: true }),
			).toBe(true);
		});
	});

	it("keeps the browser out of it for as long as the keys are held", () => {
		const save = vi.fn();
		stops.push(hotkey("mod+s", save));
		const ctrl = { ctrlKey: true };
		expect(press("s", ctrl).defaultPrevented).toBe(true);
		expect(press("s", { ...ctrl, repeat: true }).defaultPrevented).toBe(true);
		expect(save).toHaveBeenCalledTimes(1);
	});

	it("ignores the keydown a browser sends when it fills a form", () => {
		const fn = vi.fn();
		stops.push(hotkey("a", fn));
		expect(() =>
			document.body.dispatchEvent(new Event("keydown", { bubbles: true })),
		).not.toThrow();
		expect(fn).not.toHaveBeenCalled();
	});

	it("reports a key it does not know, in development only", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		stops.push(hotkey("mod+entr", () => {}));
		expect(warn).not.toHaveBeenCalled();
		Reflect.set(globalThis, "__AURORA_DEV__", true);
		stops.push(hotkey(["mod+entr", "cmmd+k", "mod+k", ""], () => {}));
		expect(warn).toHaveBeenCalledTimes(3);
	});

	it("tells to write the sign itself, not Shift and the key under it", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		Reflect.set(globalThis, "__AURORA_DEV__", true);
		stops.push(hotkey(["mod+shift+/", "mod+?", "mod+shift+k"], () => {}));
		expect(warn).toHaveBeenCalledTimes(1);
		expect(warn.mock.calls[0]?.[0]).toContain("mod+shift+/");
	});
});

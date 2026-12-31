/**
 * `style=${{ … }}`: each value of a style object is bound to its own CSS
 * property, so a change writes that one and re-runs nothing else.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import * as errors from "../../src/errors.js";
import { hydrate } from "../../src/hydrate.js";
import {
	component,
	countRerenders,
	html,
	MotionValue,
	type RerenderCounter,
	type RerenderEvent,
	render,
	STYLE_PHASES,
	type StyleBinding,
	signal,
} from "../../src/index.js";
import { renderToString } from "../../src/ssr.js";
import { checkStyleValue } from "../../src/style.js";

let counter: RerenderCounter | undefined;

afterEach(() => {
	counter?.stop();
	counter = undefined;
	Reflect.deleteProperty(Element.prototype, "animate");
	document.body.replaceChildren();
});

function show(style: unknown): { el: HTMLElement; stop: () => void } {
	const host = document.createElement("div");
	const stop = render(html`<p style=${style}>x</p>`, host);
	const el = host.querySelector("p");
	if (el === null) throw new Error("no <p>");
	return { el, stop };
}

const styled = (style: StyleBinding) => show(style);

describe("a style object in the DOM", () => {
	it("writes constants, numbers in px where the property is a length", () => {
		const { el } = styled({
			opacity: 0.5,
			translateX: 4,
			translateY: -2,
			scale: 2,
			visible: false,
			backgroundColor: "#ff0000",
			borderRadius: 8,
			width: 100,
			maxHeight: "50%",
			marginLeft: "auto",
			gap: 0,
		});
		const read = (name: string) => el.style.getPropertyValue(name);
		expect(read("opacity")).toBe("0.5");
		expect(read("translate")).toBe("4px -2px");
		expect(read("scale")).toBe("2");
		expect(read("visibility")).toBe("hidden");
		expect(read("background-color")).toBe("rgb(255, 0, 0)");
		expect(read("border-radius")).toBe("8px");
		expect(read("width")).toBe("100px");
		expect(read("max-height")).toBe("50%");
		expect(read("margin-left")).toBe("auto");
		expect(read("gap")).toBe("0px");
	});

	it("writes one property for a draw-only value, and re-runs nothing else", () => {
		const events: RerenderEvent[] = [];
		counter = countRerenders({ onRerender: (e) => events.push(e) });
		const opacity = signal(1);
		const height = signal(64);
		const readHeight = vi.fn(() => height());
		const host = document.createElement("div");
		const Header = component(function Header() {
			return html`<header style=${{ opacity, height: readHeight }}><h1>${() => `h${height()}`}</h1></header>`;
		});
		render(html`<main>${Header({})}</main>`, host);
		const header = host.querySelector("header");
		if (header === null) throw new Error("no header");
		const set = vi.spyOn(header.style, "setProperty");
		counter.reset();
		events.length = 0;

		opacity(0.4);
		expect(set.mock.calls).toEqual([["opacity", "0.4"]]);
		expect(readHeight).toHaveBeenCalledTimes(1);
		// The property's own effect, and the write it made: no slot, no setup.
		expect(counter.counts()).toEqual({
			effect: 1,
			memo: 0,
			slot: 0,
			list: 0,
			attribute: 1,
			property: 0,
			setup: 0,
		});
		expect(events.find((e) => e.kind === "attribute")).toMatchObject({
			target: header,
			name: "style.opacity",
		});
	});

	it("writes nothing when the value comes out the same", () => {
		const y = signal(0);
		const { el } = styled({ opacity: () => (y() > 10 ? 0 : 1) });
		const set = vi.spyOn(el.style, "setProperty");
		y(5);
		expect(set).not.toHaveBeenCalled();
	});

	it("takes the property off for null, and leaves the others alone", () => {
		const width = signal<number | null>(10);
		const { el } = styled({ width, height: 20 });
		width(null);
		expect(el.getAttribute("style")).toBe("height: 20px;");
		width(30);
		expect(el.style.width).toBe("30px");
	});

	it("stops following once the element is gone", () => {
		const opacity = signal(1);
		const { el, stop } = styled({ opacity });
		stop();
		opacity(0.1);
		expect(el.style.opacity).toBe("1");
	});

	it("hands motion values to the browser's animations, a signal beside one too", () => {
		const frames: Keyframe[][] = [];
		Reflect.set(Element.prototype, "animate", (keyframes: Keyframe[]) => {
			frames.push(keyframes);
			return { cancel() {}, currentTime: null };
		});
		const x = new MotionValue(3);
		const y = signal(1);
		const { el } = styled({ translateX: x, translateY: y, opacity: 0.5 });
		expect(frames.at(-1)).toEqual([{ translate: "3px 1px" }]);
		y(7);
		expect(frames.at(-1)).toEqual([{ translate: "3px 7px" }]);
		x.set(5);
		expect(frames.at(-1)).toEqual([{ translate: "5px 7px" }]);
		expect(el.style.opacity).toBe("0.5");
		expect(el.style.getPropertyValue("translate")).toBe("");
	});

	it("leaves a string, and a function that gives one, as they were", () => {
		expect(show("color: red").el.getAttribute("style")).toBe("color: red");
		const width = signal(1);
		const { el } = show(() => `width: ${width()}px`);
		width(2);
		expect(el.getAttribute("style")).toBe("width: 2px");
	});
});

describe("what a style object refuses", () => {
	it.each<[string, unknown]>([
		["an unknown property", { rotate: 4 }],
		["a name of Object.prototype", { toString: 1 }],
		["a motion value on a layout property", { width: new MotionValue(1) }],
		["a side beside its shorthand", { paddingTop: 1, padding: 2 }],
		["text for a number", { opacity: "0.5" }],
		["a unit", { width: "3rem" }],
		["auto where CSS has none", { padding: "auto" }],
		["a number that is none", { height: Number.NaN }],
		["another declaration in a colour", { backgroundColor: "red;top:0" }],
		["a comment in a colour", { backgroundColor: "red/*" }],
	])("%s, in the browser and on the server", (_, style) => {
		expect(() => show(style)).toThrow(errors.E_AURORA_INVALID_STYLE);
		expect(() => renderToString(html`<p style=${style}></p>`)).toThrow(
			errors.E_AURORA_INVALID_STYLE,
		);
	});

	it("takes what CSS writes a colour with", () => {
		for (const color of ["#fff", "rgb(0 0 0 / 50%)", "var(--a)", "red"]) {
			expect(checkStyleValue("backgroundColor", color)).toBe(color);
		}
	});
});

describe("a style object on the server", () => {
	const y = new MotionValue(100);
	const style = {
		opacity: y.interpolate([0, 200], [1, 0]),
		translateY: () => -4,
		height: signal(64),
		width: undefined,
		borderColor: () => null,
	};
	const text = "opacity:0.5;translate:0px -4px;height:64px";

	it("writes every value as it is now, by the plan and by the scanner", () => {
		expect(renderToString(html`<p style="${style}">x</p>`)).toBe(
			`<p style="${text}">x</p>`,
		);
		expect(renderToString(html`<p style=${style}>x</p>`)).toContain("0.5");
		// `motion` has no plan: the scanner renders the whole template.
		expect(renderToString(html`<p motion="${{}}" style="${style}">x</p>`)).toBe(
			`<p style="${text}">x</p>`,
		);
	});

	it("leaves the attribute out when nothing is set", () => {
		expect(renderToString(html`<p style="${{}}">x</p>`)).toBe("<p>x</p>");
	});

	it("is taken over by hydration, then followed", () => {
		const height = signal(64);
		const App = () => html`<p style=${{ height, opacity: 0.5 }}>x</p>`;
		const host = document.createElement("div");
		host.innerHTML = renderToString(App());
		const p = host.querySelector("p");
		const before = p?.style.cssText;
		const stop = hydrate(host, App);
		expect(host.querySelector("p")).toBe(p);
		expect(p?.style.cssText).toBe(before);
		height(80);
		expect(p?.style.height).toBe("80px");
		expect(p?.style.opacity).toBe("0.5");
		stop();
	});
});

it("names the phase of every property", () => {
	expect(STYLE_PHASES.opacity).toBe("draw");
	expect(STYLE_PHASES.height).toBe("layout");
});

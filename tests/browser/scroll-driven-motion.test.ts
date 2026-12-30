/**
 * What a scroll container drives goes where `interpolate` says, however long
 * the container is: the browser draws straight lines between keyframes, so the
 * curve is right only if each of its bends is one.
 */

import { afterEach, describe, expect, it } from "vitest";
import { MotionValue } from "../../src/core.js";
import { each, html, render, signal } from "../../src/index.js";

const frames = () =>
	new Promise<void>((resolve) => {
		requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
	});

const timeline: unknown = Reflect.get(globalThis, "ScrollTimeline");
const stops: Array<() => void> = [];

afterEach(() => {
	for (const stop of stops.splice(0)) stop();
	Reflect.set(globalThis, "ScrollTimeline", timeline);
	document.body.replaceChildren();
});

function find(host: Element, selector: string): HTMLElement {
	const el = host.querySelector(selector);
	if (!(el instanceof HTMLElement)) throw new Error(`no ${selector}`);
	return el;
}

/** A header driven by a container whose content is `rows` of 40 px. */
async function scene(motion: (y: MotionValue) => unknown, rows: number) {
	const host = document.createElement("div");
	document.body.append(host);
	const y = new MotionValue(0);
	const list = signal(Array.from({ length: rows }, (_, i) => i));
	stops.push(
		render(
			html`<header motion=${motion(y)}>title</header>
				<div class="box" style="height:200px;overflow-y:auto" scroll-y=${y}>
					${each(
						list,
						(row) => row,
						(row) => html`<p style="height:40px;margin:0">${row}</p>`,
					)}
				</div>`,
			host,
		),
	);
	const box = find(host, ".box");
	const header = find(host, "header");
	await frames();
	return {
		list,
		box,
		at: async (offset: number) => {
			box.scrollTop = offset;
			await frames();
			expect(box.scrollTop).toBe(offset);
			return getComputedStyle(header);
		},
	};
}

const fading = (y: MotionValue) => ({
	opacity: y.interpolate([0, 200], [1, 0.2]),
	translateY: y.interpolate([0, 200], [0, -12]),
});

const shift = (style: CSSStyleDeclaration) =>
	Number.parseFloat(style.translate.split(" ")[1] ?? "0");

async function expectFading(at: (y: number) => Promise<CSSStyleDeclaration>) {
	for (const [offset, opacity, y] of [
		[0, 1, 0],
		[100, 0.6, -6],
		[190, 0.24, -11.4],
		[200, 0.2, -12],
		[210, 0.2, -12],
		[400, 0.2, -12],
	] as const) {
		const style = await at(offset);
		expect(Number(style.opacity), `opacity at ${offset}`).toBeCloseTo(
			opacity,
			2,
		);
		expect(shift(style), `translate at ${offset}`).toBeCloseTo(y, 1);
	}
}

describe("aurora > values driven by a scroll container", () => {
	it("has a scroll timeline to test", () => {
		expect(timeline).toBeTypeOf("function");
	});

	it.each([30, 300, 1500])("bends where it should, %i rows", async (rows) => {
		await expectFading((await scene(fading, rows)).at);
	});

	it("gives the same without a scroll timeline", async () => {
		Reflect.deleteProperty(globalThis, "ScrollTimeline");
		await expectFading((await scene(fading, 300)).at);
	});

	it("stays right when rows are added or taken out", async () => {
		const { list, at } = await scene(fading, 30);
		list(Array.from({ length: 600 }, (_, i) => i));
		await frames();
		await expectFading(at);
		list(Array.from({ length: 40 }, (_, i) => i));
		await frames();
		await expectFading(at);
	});

	it("bends through an interpolation of an interpolation, and jumps at a step", async () => {
		const { at } = await scene(
			(y) => ({
				// 0 to 1 over 400 px, of which only the middle half fades.
				opacity: y
					.interpolate([0, 400], [0, 1])
					.interpolate([0.25, 0.75], [1, 0]),
				translateY: y.interpolate([0, 150, 150, 300], [0, 0, 50, 50]),
			}),
			1500,
		);
		for (const [offset, opacity, y] of [
			[100, 1, 0],
			[149, 0.755, 0],
			[151, 0.745, 50],
			[200, 0.5, 50],
			[300, 0, 50],
			[350, 0, 50],
		] as const) {
			const style = await at(offset);
			expect(Number(style.opacity), `opacity at ${offset}`).toBeCloseTo(
				opacity,
				2,
			);
			expect(shift(style), `translate at ${offset}`).toBeCloseTo(y, 1);
		}
	});

	it("shows and hides at the half of `visible`, both ways", async () => {
		const { at } = await scene(
			(y) => ({ visible: y.interpolate([0, 300, 600], [1, 0, 1]) }),
			1500,
		);
		expect((await at(148)).visibility).toBe("visible");
		expect((await at(152)).visibility).toBe("hidden");
		expect((await at(448)).visibility).toBe("hidden");
		expect((await at(452)).visibility).toBe("visible");
	});
});

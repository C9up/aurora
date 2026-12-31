/**
 * The header of the spike-4 MotionDemo, written with a style object: the
 * scroll drives its opacity and its place without a script, a signal its
 * height, and neither re-runs what the other does.
 */

import { afterEach, describe, expect, it } from "vitest";
import {
	countRerenders,
	html,
	hydrate,
	MotionValue,
	type RerenderCounter,
	render,
	renderToString,
	signal,
} from "../../src/index.js";

const frames = () =>
	new Promise<void>((resolve) => {
		requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
	});

const stops: Array<() => void> = [];
let counter: RerenderCounter | undefined;

afterEach(() => {
	counter?.stop();
	counter = undefined;
	for (const stop of stops.splice(0)) stop();
	document.body.replaceChildren();
});

function find(host: Element, selector: string): HTMLElement {
	const el = host.querySelector(selector);
	if (!(el instanceof HTMLElement)) throw new Error(`no ${selector}`);
	return el;
}

function scene() {
	const y = new MotionValue(0);
	const height = signal(64);
	const color = signal("rgb(255, 255, 255)");
	const view = () => html`<div>
		<header style="${{
			opacity: y.interpolate([0, 200], [1, 0.2]),
			translateY: y.interpolate([0, 200], [0, -12]),
			translateX: 3,
			height,
			backgroundColor: color,
		}}">title</header>
		<div class="box" style="height:200px;overflow-y:auto" scroll-y=${y}>
			<div style="height:2000px"></div>
		</div>
	</div>`;
	return { view, height, color };
}

async function check(
	host: HTMLElement,
	{ height, color }: ReturnType<typeof scene>,
) {
	const header = find(host, "header");
	const box = find(host, ".box");
	await frames();
	counter = countRerenders();
	for (const [offset, opacity, translate] of [
		[0, 1, "3px"],
		[100, 0.6, "3px -6px"],
		[400, 0.2, "3px -12px"],
	] as const) {
		box.scrollTop = offset;
		await frames();
		const style = getComputedStyle(header);
		expect(Number(style.opacity)).toBeCloseTo(opacity, 2);
		expect(style.translate).toBe(translate);
	}
	// Scrolling is not a re-render: nothing of aurora ran.
	expect(Object.values(counter.counts()).every((n) => n === 0)).toBe(true);

	const top = box.getBoundingClientRect().top;
	color("rgb(255, 0, 0)");
	expect(getComputedStyle(header).backgroundColor).toBe("rgb(255, 0, 0)");
	expect(box.getBoundingClientRect().top).toBe(top);
	expect(counter.counts()).toMatchObject({ effect: 1, attribute: 1, slot: 0 });

	height(100);
	expect(box.getBoundingClientRect().top).toBe(top + 36);
	expect(counter.counts()).toMatchObject({ effect: 2, attribute: 2, slot: 0 });
	expect(find(host, "header")).toBe(header);
}

describe("aurora > a style object in a browser", () => {
	it("drives the MotionDemo header", async () => {
		const host = document.createElement("div");
		document.body.append(host);
		const s = scene();
		stops.push(render(s.view(), host));
		await check(host, s);
	});

	it("does the same once hydrated", async () => {
		const host = document.createElement("div");
		document.body.append(host);
		const s = scene();
		host.innerHTML = renderToString(s.view());
		const header = find(host, "header");
		expect(header.getAttribute("style")).toBe(
			"opacity:1;translate:3px 0px;height:64px;background-color:rgb(255, 255, 255)",
		);
		stops.push(hydrate(host, s.view));
		await check(host, s);
	});
});

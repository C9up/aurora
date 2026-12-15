/**
 * `@longpress`, `@pan`, `@swipe` under real touches: Chromium turns the
 * touches CDP sends into pointer events, and its own tap into a click, as a
 * phone's browser does.
 */

// The Playwright provider types cdp()'s send(); vitest.browser.config.ts,
// which loads them for the run, is outside the typecheck.
import type {} from "@vitest/browser-playwright";
import { afterEach, describe, expect, it } from "vitest";
import { cdp } from "vitest/browser";
import { html, render } from "../../src/index.js";

type Seen = { [key: string]: unknown };

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Where a point of this frame is in the page CDP touches. */
function onPage(x: number, y: number): { x: number; y: number } {
	const frame = window.frameElement;
	if (!frame) return { x, y };
	const box = frame.getBoundingClientRect();
	const scale = box.width / window.innerWidth;
	return { x: box.left + x * scale, y: box.top + y * scale };
}

async function touch(
	type: "touchStart" | "touchMove" | "touchEnd",
	x = 0,
	y = 0,
): Promise<void> {
	await cdp().send("Input.dispatchTouchEvent", {
		type,
		touchPoints: type === "touchEnd" ? [] : [onPage(x, y)],
	});
}

function box(): { el: HTMLElement; seen: Seen[]; host: HTMLElement } {
	const seen: Seen[] = [];
	const record = (event: Seen | MouseEvent) => {
		seen.push(
			event instanceof MouseEvent
				? {
						type: event.type,
						locationX: Reflect.get(event, "locationX"),
						locationY: Reflect.get(event, "locationY"),
					}
				: { ...event },
		);
	};
	const host = document.createElement("div");
	host.style.cssText = "position:fixed;left:0;top:0";
	document.body.append(host);
	render(
		html`<div class="pad" style="position:absolute;left:20px;top:30px;width:300px;height:300px" @click=${record} @longpress=${record} @pan=${record}></div>`,
		host,
	);
	const el = host.querySelector(".pad");
	if (!(el instanceof HTMLElement)) throw new Error("not rendered");
	return { el, seen, host };
}

let cleanup: (() => void) | undefined;
afterEach(() => cleanup?.());

describe("aurora > gestures under real touches", () => {
	it("a tap clicks, with where it is in the element", async () => {
		const { seen, host } = box();
		cleanup = () => host.remove();
		await touch("touchStart", 60, 70);
		await wait(50);
		await touch("touchEnd");
		await wait(100);
		expect(seen.map((e) => e.type)).toEqual(["click"]);
		// The click of a tap lands on whole pixels of the scaled test frame.
		expect(Math.abs(Number(seen[0]?.locationX) - 40)).toBeLessThanOrEqual(1);
		expect(Math.abs(Number(seen[0]?.locationY) - 40)).toBeLessThanOrEqual(1);
	});

	it("a long press fires once, and its release does not click", async () => {
		const { seen, host } = box();
		cleanup = () => host.remove();
		await touch("touchStart", 100, 100);
		await wait(700);
		await touch("touchEnd");
		await wait(100);
		expect(seen.map((e) => e.type)).toEqual(["longpress"]);
		expect(seen[0]).toMatchObject({ locationX: 80, locationY: 70 });
	});

	it("a drag pans from where the finger came down, and does not click", async () => {
		const { seen, host, el } = box();
		cleanup = () => host.remove();
		expect(el.style.touchAction).toBe("none");
		await touch("touchStart", 50, 50);
		for (const x of [70, 90, 110]) {
			await wait(30);
			await touch("touchMove", x, 50);
		}
		await wait(30);
		await touch("touchEnd");
		await wait(100);
		expect(seen.map((e) => e.phase ?? e.type)).toEqual([
			"start",
			"move",
			"move",
			"end",
		]);
		expect(seen[0]).toMatchObject({ locationX: 30, dx: 20, vx: 0 });
		expect(seen[2]).toMatchObject({ locationX: 90, dx: 60 });
		expect(Number(seen[2]?.vx)).toBeGreaterThan(0);
	});
});

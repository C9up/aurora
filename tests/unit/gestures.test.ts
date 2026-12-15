/**
 * `@longpress`, `@pan`, `@swipe` in the browser: recognized from pointer
 * events with orbit-host's thresholds (10 px slop, 500 ms, 500 px/s) and its
 * payloads, so a template and its handler behave alike on the phone.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	component,
	html,
	hydrate,
	render,
	renderToString,
} from "../../src/index.js";

type Seen = { [key: string]: unknown };

beforeEach(() => {
	vi.useFakeTimers();
});
afterEach(() => {
	vi.useRealTimers();
	document.body.replaceChildren();
});

function pointer(
	target: EventTarget,
	type: string,
	x: number,
	y: number,
	init: PointerEventInit = {},
): void {
	target.dispatchEvent(
		new PointerEvent(type, {
			bubbles: true,
			clientX: x,
			clientY: y,
			pointerId: 1,
			isPrimary: true,
			pointerType: "touch",
			button: 0,
			...init,
		}),
	);
}

/** A press at (x, y), then moves every 16 ms, then a release where it ends. */
function stroke(el: Element, points: Array<[number, number]>): void {
	const [first, ...rest] = points;
	if (!first) return;
	pointer(el, "pointerdown", ...first);
	for (const [x, y] of rest) {
		vi.advanceTimersByTime(16);
		pointer(el, "pointermove", x, y);
	}
	const last = points[points.length - 1] ?? first;
	vi.advanceTimersByTime(16);
	pointer(el, "pointerup", ...last);
}

/** A 384 x 384 box at (24, 32) on the page, its listeners recording. */
function box(listen: (seen: Seen[]) => ReturnType<typeof html>) {
	const seen: Seen[] = [];
	const host = document.createElement("div");
	document.body.append(host);
	const dispose = render(listen(seen), host);
	const el = host.querySelector("[data-box]");
	if (!(el instanceof HTMLElement)) throw new Error("no box");
	el.getBoundingClientRect = () => new DOMRect(24, 32, 384, 384);
	return { el, seen, dispose };
}

const all = (seen: Seen[]) => {
	const record = (event: Seen) => {
		seen.push(
			event instanceof Event
				? {
						type: event.type,
						locationX: event.locationX,
						locationY: event.locationY,
					}
				: { ...event },
		);
	};
	return html`<div data-box @click=${record} @longpress=${record} @pan=${record} @swipe=${record}><p>koala</p></div>`;
};

describe("gestures in the browser", () => {
	it("pans from where the finger came down, then where it is, and ends", () => {
		const { el, seen } = box(all);
		stroke(el, [
			[100, 200],
			[120, 205],
			[150, 210],
		]);
		const pans = seen.filter((e) => e.type === "pan");
		expect(pans.map((e) => e.phase)).toEqual(["start", "move", "end"]);
		expect(pans[0]).toMatchObject({
			pageX: 100,
			pageY: 200,
			locationX: 76,
			locationY: 168,
			dx: 20,
			dy: 5,
			vx: 0,
			vy: 0,
		});
		expect(pans[1]).toMatchObject({
			pageX: 150,
			pageY: 210,
			locationX: 126,
			locationY: 178,
			dx: 50,
			dy: 10,
		});
		// 50 px in 32 ms.
		expect(pans[1]?.vx).toBeCloseTo(1562.5);
		expect(pans[2]).toMatchObject({ phase: "end", dx: 50, dy: 10 });
	});

	it("is a swipe when it ends fast, and a pan cancels the click", () => {
		const { el, seen } = box(all);
		stroke(el, [
			[300, 100],
			[260, 102],
			[200, 104],
		]);
		el.click();
		expect(seen.map((e) => e.type)).toEqual(["pan", "pan", "pan", "swipe"]);
		expect(seen[3]).toMatchObject({ direction: "left", pageX: 200 });
	});

	it("is no swipe when it ends slowly", () => {
		const { el, seen } = box(all);
		pointer(el, "pointerdown", 0, 0);
		vi.advanceTimersByTime(200);
		pointer(el, "pointermove", 20, 0);
		vi.advanceTimersByTime(200);
		pointer(el, "pointermove", 40, 0);
		vi.advanceTimersByTime(200);
		pointer(el, "pointerup", 41, 0);
		expect(seen.map((e) => e.type)).toEqual(["pan", "pan", "pan"]);
	});

	it("takes the release velocity over the last 100 ms only", () => {
		// 40 px in the last 50 ms (800 px/s), but 40 px over the whole 110 ms
		// (364 px/s): the press at 0 ms is out of the window at the release.
		const { el, seen } = box(all);
		pointer(el, "pointerdown", 0, 0);
		vi.advanceTimersByTime(60);
		pointer(el, "pointermove", 0, 0);
		vi.advanceTimersByTime(40);
		pointer(el, "pointermove", 30, 0);
		vi.advanceTimersByTime(10);
		pointer(el, "pointerup", 40, 0);
		expect(seen.map((e) => e.type)).toEqual(["pan", "pan", "swipe"]);
		expect(seen[1]?.vx).toBeCloseTo(800);
		expect(seen[2]).toMatchObject({ direction: "right" });
	});

	it("long-presses after 500 ms held, and the release fires no click", () => {
		const { el, seen } = box(all);
		pointer(el, "pointerdown", 50, 60);
		vi.advanceTimersByTime(499);
		expect(seen).toEqual([]);
		vi.advanceTimersByTime(1);
		// Held a while longer: the click is still swallowed at the release.
		vi.advanceTimersByTime(2000);
		pointer(el, "pointerup", 50, 60);
		el.click();
		expect(seen).toEqual([
			{
				type: "longpress",
				pageX: 50,
				pageY: 60,
				locationX: 26,
				locationY: 28,
			},
		]);
	});

	it("clicks on a tap, with where it is in the element", () => {
		const { el, seen } = box(all);
		stroke(el, [
			[30, 40],
			[33, 42],
		]);
		el.dispatchEvent(
			new MouseEvent("click", { bubbles: true, clientX: 33, clientY: 42 }),
		);
		expect(seen).toEqual([{ type: "click", locationX: 9, locationY: 10 }]);
		// The next tap's click is not swallowed either.
		vi.advanceTimersByTime(1000);
		el.click();
		expect(seen).toHaveLength(2);
	});

	it("cancels the click of a press moved past the slop, with no pan to claim it", () => {
		const { el, seen } = box(
			(seen) =>
				html`<div data-box @click=${() => seen.push({ type: "click" })} @longpress=${() => seen.push({ type: "longpress" })}></div>`,
		);
		pointer(el, "pointerdown", 0, 0);
		pointer(el, "pointermove", 30, 0);
		// Held past 500 ms after moving away: no long press either.
		vi.advanceTimersByTime(600);
		pointer(el, "pointerup", 30, 0);
		el.click();
		expect(seen).toEqual([]);
		pointer(el, "pointerdown", 0, 0);
		pointer(el, "pointerup", 0, 0);
		el.click();
		expect(seen).toEqual([{ type: "click" }]);
	});

	it("ends a pan the browser cancels", () => {
		const { el, seen } = box(all);
		pointer(el, "pointerdown", 0, 0);
		vi.advanceTimersByTime(16);
		pointer(el, "pointermove", 30, 0);
		pointer(el, "pointercancel", 30, 0);
		expect(seen.map((e) => e.phase)).toEqual(["start", "cancel"]);
		expect(seen[1]).toMatchObject({ dx: 30, vx: 0 });
	});

	it("leaves a press to the nearest element that listens", () => {
		const outer: string[] = [];
		const inner: string[] = [];
		const { el } = box(
			() =>
				html`<div data-box @pan=${() => outer.push("pan")}><p data-inner @pan=${(e: Seen) => inner.push(String(e.phase))}>row</p></div>`,
		);
		const row = el.querySelector("[data-inner]");
		if (!row) throw new Error("no row");
		stroke(row, [
			[0, 0],
			[40, 0],
		]);
		expect(inner).toEqual(["start", "end"]);
		expect(outer).toEqual([]);
	});

	it("follows the mouse's main button and the pen, not a second finger", () => {
		const { el, seen } = box(all);
		pointer(el, "pointerdown", 0, 0, { pointerType: "mouse", button: 2 });
		pointer(el, "pointermove", 40, 0, { pointerType: "mouse" });
		pointer(el, "pointerdown", 0, 0, { isPrimary: false, pointerId: 2 });
		pointer(el, "pointermove", 40, 0, { pointerId: 2 });
		expect(seen).toEqual([]);
		for (const pointerType of ["mouse", "pen"]) {
			pointer(el, "pointerdown", 0, 0, { pointerType });
			vi.advanceTimersByTime(16);
			pointer(el, "pointermove", 40, 0, { pointerType });
			pointer(el, "pointerup", 40, 0, { pointerType });
		}
		expect(seen.filter((e) => e.phase === "start")).toHaveLength(2);
	});

	it("keeps the page from scrolling under a pan, and lets go once disposed", () => {
		const { el, dispose } = box(all);
		expect(el.style.touchAction).toBe("none");
		const swipe = box(() => html`<div data-box @swipe=${() => {}}></div>`);
		expect(swipe.el.style.touchAction).toBe("pan-y");
		const own = box(
			() =>
				html`<div data-box style="touch-action: pan-x" @pan=${() => {}}></div>`,
		);
		expect(own.el.style.touchAction).toBe("pan-x");
		dispose();
		expect(el.style.touchAction).toBe("");
	});

	describe("a click that bubbles", () => {
		/** A button at left 30 in a div at left 10, both listening to clicks. */
		const nested = (seen: Seen[]) => {
			const record = (where: string) => (event: MouseEvent) => {
				seen.push({
					where,
					locationX: Reflect.get(event, "locationX"),
					locationY: Reflect.get(event, "locationY"),
				});
			};
			return html`<div data-outer @click=${record("outer")}><button data-inner @click=${record("inner")}>go</button></div>`;
		};

		function clickIn(host: Element, seen: Seen[]): MouseEvent {
			const outer = host.querySelector("[data-outer]");
			const inner = host.querySelector("[data-inner]");
			if (outer === null || inner === null) throw new Error("no boxes");
			outer.getBoundingClientRect = () => new DOMRect(10, 5, 200, 100);
			inner.getBoundingClientRect = () => new DOMRect(30, 20, 50, 20);
			const event = new MouseEvent("click", {
				bubbles: true,
				clientX: 40,
				clientY: 25,
			});
			inner.dispatchEvent(event);
			expect(seen).toEqual([
				{ where: "inner", locationX: 10, locationY: 5 },
				{ where: "outer", locationX: 30, locationY: 20 },
			]);
			return event;
		}

		it("gives each rendered listener where it is in its own element", () => {
			const seen: Seen[] = [];
			const host = document.createElement("div");
			document.body.append(host);
			render(nested(seen), host);
			const event = clickIn(host, seen);
			// Still the DOM's event, propagated as usual.
			expect(event.eventPhase).toBe(Event.NONE);
			expect(event.cancelBubble).toBe(false);
		});

		it("gives each hydrated listener where it is in its own element", () => {
			const seen: Seen[] = [];
			const host = document.createElement("div");
			document.body.append(host);
			const Nested = component(() => nested(seen));
			host.innerHTML = renderToString(Nested());
			hydrate(host, Nested);
			clickIn(host, seen);
		});

		it("leaves a location the event already carries", () => {
			const seen: Seen[] = [];
			const host = document.createElement("div");
			document.body.append(host);
			render(nested(seen), host);
			const inner = host.querySelector("[data-inner]");
			if (inner === null) throw new Error("no button");
			const event = new MouseEvent("click", { bubbles: true });
			Object.defineProperties(event, {
				locationX: { value: 7 },
				locationY: { value: 8 },
			});
			inner.dispatchEvent(event);
			expect(seen).toEqual([
				{ where: "inner", locationX: 7, locationY: 8 },
				{ where: "outer", locationX: 7, locationY: 8 },
			]);
		});
	});
});

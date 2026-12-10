/**
 * A `motion=${…}` binding animates the element before it is in the page. A
 * clone of a `<template>`'s content belongs to the template's inert document,
 * whose timeline never runs: the animation was lost once the element joined
 * the page, and a view moved by a motion value stood where it was.
 */

import { describe, expect, it } from "vitest";
import { MotionValue } from "../../src/core.js";
import { html, render } from "../../src/index.js";

const frames = () =>
	new Promise<void>((resolve) => {
		requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
	});

describe("aurora > motion in a rendered template", () => {
	it("keeps the place a motion value gives, once the element is in the page", async () => {
		const host = document.createElement("div");
		document.body.append(host);
		const shift = new MotionValue(24);
		render(
			html`<div class="moved" style="width:10px;height:10px" motion=${{ translateX: shift }}></div>`,
			host,
		);
		await frames();
		const el = host.querySelector(".moved");
		if (!(el instanceof HTMLElement)) throw new Error("not rendered");
		expect(getComputedStyle(el).translate).toBe("24px");
		expect(el.getBoundingClientRect().x - host.getBoundingClientRect().x).toBe(
			24,
		);
		host.remove();
	});
});

/**
 * An element may outlive its template: the page's last focused element, a node
 * a drag still holds. What its listener closed over must not.
 */
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it } from "vitest";
import { html, render } from "../../src/index.js";

setFlagsFromString("--expose-gc");
const gc: () => void = runInNewContext("gc");

afterEach(() => {
	document.body.innerHTML = "";
});

/** Its own frame, so no local of the test keeps the object alive. */
function mountAndDispose(refs: WeakRef<object>[]): Element | null {
	const secret = { payload: "x".repeat(20_000) };
	refs.push(new WeakRef(secret));
	const host = document.createElement("div");
	document.body.append(host);
	const dispose = render(
		html`<button @click=${() => void secret.payload.length}>Go</button>`,
		host,
	);
	const button = host.querySelector("button");
	button?.click();
	dispose();
	return button;
}

describe("aurora > listeners", () => {
	it("let go of what they closed over once disposed, even if the element is held", async () => {
		const refs: WeakRef<object>[] = [];
		const held = mountAndDispose(refs);
		expect(held).not.toBeNull();
		for (let i = 0; i < 3; i++) {
			await new Promise((resolve) => setTimeout(resolve, 5));
			gc();
		}
		expect(refs[0]?.deref()).toBeUndefined();
		// Read after the collection, so the element itself is still held here.
		expect(held?.tagName).toBe("BUTTON");
	});
});

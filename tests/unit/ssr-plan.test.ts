/**
 * What a template's plan must not change: a render that follows it writes what
 * reading the template slot by slot writes, and goes back to reading when a
 * value left the markup somewhere the plan does not know.
 */

import { describe, expect, it } from "vitest";
import { html, renderToString } from "../../src/index.js";

describe("aurora > ssr > render plan", () => {
	it("escapes text and attribute values, however many characters need it", () => {
		const view = (v: unknown) => html`<p title="${v}">${v}</p>`;
		expect(renderToString(view(`<a>&&"b'\r`))).toBe(
			`<p title="&lt;a&gt;&amp;&amp;&quot;b&#39;&#13;"><!--$-->&lt;a&gt;&amp;&amp;"b'\r<!--/$--></p>`,
		);
		expect(renderToString(view("plain"))).toBe(
			'<p title="plain"><!--$-->plain<!--/$--></p>',
		);
		expect(renderToString(view("\u00e9>"))).toBe(
			'<p title="\u00e9&gt;"><!--$-->\u00e9&gt;<!--/$--></p>',
		);
	});

	it("omits and keeps attributes by the value of each render", () => {
		const view = (on: unknown, id: unknown) =>
			html`<button ?disabled="${on}" id="${id}">x</button>`;
		const on = renderToString(view(true, "a"));
		expect(on).toContain("disabled");
		expect(on).toContain('id="a"');
		const off = renderToString(view(false, null));
		expect(off).not.toContain("disabled");
		expect(off).not.toContain("id=");
		expect(renderToString(view(true, "a"))).toBe(on);
	});

	it("refuses a slot after a nested template that opened a script", () => {
		const view = (inner: unknown) => html`<div>${inner}${"after"}</div>`;
		const plain = renderToString(view("a"));
		expect(() => renderToString(view(html`<script>`))).toThrow(
			/cannot go inside <script>/,
		);
		expect(renderToString(view("a"))).toBe(plain);
	});

	it("reads the parts of a URL together at each render", () => {
		const view = (a: string, b: string) => html`<a href="${a}${b}">x</a>`;
		expect(renderToString(view("/a", "/b"))).toBe('<a href="/a/b">x</a>');
		expect(renderToString(view("java", "script:alert(1)"))).toContain(
			'href="unsafe:javascript:alert(1)"',
		);
	});
});

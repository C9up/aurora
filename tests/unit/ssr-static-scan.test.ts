/**
 * The server reads a template's static text once.
 *
 * Each render used to feed every static chunk of a template to a new scanner,
 * character by character, to learn the context of each slot — 18% of the CPU of
 * a page request, for text that never changes. The scanner's state before and
 * after each chunk is now recorded at the first render, and a later render that
 * reaches the chunk in the same state takes the recorded end.
 *
 * What must not change is what the checks see: a render that reaches a chunk in
 * ANOTHER state — a slot before it opened a script, say — scans it again.
 */

import { afterEach, describe, expect, it, vi } from "vitest";
import { html, renderToString } from "../../src/index.js";
import { TemplateScanner } from "../../src/templateScanner.js";

afterEach(() => {
	vi.restoreAllMocks();
});

describe("aurora > ssr > static text scanned once", () => {
	it("does not scan a template's static text again at the next render", () => {
		const view = (name: string) =>
			html`<section class="card"><h2 title="${name}">Hello ${name}</h2></section>`;
		const first = renderToString(view("Ada"));

		const consume = vi.spyOn(TemplateScanner.prototype, "consume");
		const second = renderToString(view("Ada"));

		expect(second).toBe(first);
		// Only the attribute value is scanned. The template's own markup is not,
		// nor the text: escaped, it holds no `<` that could move the scanner.
		expect(consume.mock.calls.map(([chunk]) => chunk)).toEqual(["Ada"]);
	});

	it("does not scan a nested template again for each template around it", () => {
		const view = () => html`<ul>${[1, 2].map((n) => html`<li>${n}</li>`)}</ul>`;
		const first = renderToString(view());

		const consume = vi.spyOn(TemplateScanner.prototype, "consume");
		expect(renderToString(view())).toBe(first);
		expect(consume).not.toHaveBeenCalled();
	});

	it("scans a nested template that left something open, however deep", () => {
		// `<script` reads as an attribute name to the template it is written in,
		// whose nested one left a tag open. In the page, the marker after that one
		// closes the tag first, and the script is a script.
		const open = html`<input class="a" title="b`;
		const middle = html`<td>${open}"${""}<script> text `;
		expect(() => renderToString(html`<p>${middle}</p>`)).toThrow();

		const script = html`<script>`;
		expect(() =>
			renderToString(html`<p>${html`<b>${script}</b>`}${"code()"}</p>`),
		).toThrow(/cannot go inside <script>/);
	});

	it("renders the same markup from the recorded states as from a scan", () => {
		const view = (href: string, label: string) =>
			html`<nav><a href="${href}" class="link">${label}</a><svg><title>${label}</title></svg></nav>`;
		const expected =
			'<nav><a href="/home" class="link"><!--$-->Home<!--/$--></a><svg><title><!--$-->Home<!--/$--></title></svg></nav>';
		expect(renderToString(view("/home", "Home"))).toBe(expected);
		expect(renderToString(view("/home", "Home"))).toBe(expected);
		// The URL guard still reads the whole value at a cached render.
		expect(renderToString(view("javascript:alert(1)", "x"))).toContain(
			'href="unsafe:javascript:alert(1)"',
		);
	});

	it("carries the counters a slot moved, so a URL value is still held whole", () => {
		// The value of `title` is as long as the slot makes it, a different length
		// at each render; `href` begins inside the static chunk after it, with
		// `java` already in it. Which part of that chunk is the value is told by
		// the value length, so a replay must count it from where `href` began.
		const view = (title: string, rest: string) =>
			html`<a title="${title}" href="java${rest}">x</a>`;
		expect(renderToString(view("a", "script:alert(1)"))).toBe(
			'<a title="a" href="unsafe:javascript:alert(1)">x</a>',
		);
		expect(renderToString(view("a much longer title", "script:alert(1)"))).toBe(
			'<a title="a much longer title" href="unsafe:javascript:alert(1)">x</a>',
		);
		expect(renderToString(view("", "/x"))).toBe(
			'<a title="" href="java/x">x</a>',
		);

		// A chunk that only lengthens the value open before it.
		const joined = (a: string, b: string) => html`<a href="${a}/${b}">x</a>`;
		expect(renderToString(joined("/ok", "page"))).toBe(
			'<a href="/ok/page">x</a>',
		);
		expect(renderToString(joined("javascript:alert(1)", "y"))).toBe(
			'<a href="unsafe:javascript:alert(1)/y">x</a>',
		);
	});

	it("scans a chunk again when a slot before it left the scanner elsewhere", () => {
		const view = (inner: unknown) =>
			html`<div>${inner}<b title="${"t"}">x</b></div>`;

		// Recorded with a text slot that leaves the scanner in text.
		expect(renderToString(view("plain"))).toBe(
			'<div><!--$-->plain<!--/$--><b title="t">x</b></div>',
		);
		// A nested template that opens a script puts the rest of the outer
		// template in it, where a slot is refused. The recorded state, reached
		// from text, would have called the slot an attribute value.
		expect(() => renderToString(view(html`<script>`))).toThrow();
		// And back: the text state still renders as it did.
		expect(renderToString(view("plain"))).toBe(
			'<div><!--$-->plain<!--/$--><b title="t">x</b></div>',
		);
	});
});

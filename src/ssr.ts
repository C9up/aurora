/**
 * Server-side rendering — produces an HTML string from a `TemplateResult`
 * without ever touching the DOM.
 *
 * Reads each slot's value eagerly (signals get a one-shot snapshot,
 * functions are invoked, nested TemplateResults recurse). Event handlers
 * are dropped server-side; hydration re-binds them once the markup
 * lands in the browser.
 */

import {
	collectBuilt,
	hasTemplateContext,
	readComponentLifecycle,
	runInTemplateContext,
} from "./component.js";
import { endAll, isSignal, readValue, setOwner } from "./reactive.js";
import { neverMounted, onServer } from "./serverRender.js";
import {
	attributeSpelling,
	type RenderPlan,
	renderPlan,
	SLOT_CLOSE,
	SLOT_OPEN,
	wholeValueCloser,
} from "./ssrPlan.js";
import { isStyleObject, styleText } from "./style.js";
import {
	assertBindable,
	assertBindableProperty,
	assertInputValue,
	assertNotMarkup,
	type BindablePosition,
	prepareTemplate,
	type ScannerState,
	TemplateScanner,
} from "./templateScanner.js";
import { isTemplateResult, type TemplateResult } from "./types.js";
import {
	isUnsafeUrlValue,
	isUrlAttribute,
	isUrlList,
	neutralizeUrlValue,
	UNSAFE_URL_PREFIX,
} from "./urlGuard.js";

const VOID_ELEMENTS = new Set([
	"area",
	"base",
	"br",
	"col",
	"embed",
	"hr",
	"img",
	"input",
	"keygen",
	"link",
	"meta",
	"source",
	"track",
	"wbr",
]);

/**
 * Stringify a TemplateResult into HTML. Returns the markup ready to be
 * shipped over the wire — no surrounding `<html>`/`<head>`/`<body>`
 * unless the template includes them.
 *
 * The function walks the `strings` array directly; it does NOT depend
 * on the DOM-side template cache, so it works in any JS runtime (Node,
 * Cloudflare Workers, Bun, Deno).
 */
export function renderToString(result: TemplateResult): string {
	// The server has no unmount, so the end of the string is the end of every
	// component in it: the effects and memos their setups created subscribed to
	// what they read, and a signal that outlives the request — a module-level
	// store, a service's state — kept one dead observer per render otherwise,
	// each holding that request's whole tree. `onUnmount` is not run: nothing
	// was mounted.
	const owned = new Set<() => void>();
	try {
		return renderRetaining(result, owned);
	} finally {
		endAll(owned);
	}
}

/**
 * @internal Build a page and turn it into a string. Ends every component built
 * for it, those it does not show included.
 */
export async function buildToString(
	build: () => TemplateResult | Promise<TemplateResult>,
): Promise<string> {
	const owned = new Set<() => void>();
	try {
		return renderToString(await collectBuilt(owned, build));
	} finally {
		endAll(owned);
	}
}

/**
 * Where the components being stringified hand their disposers. Set for the
 * length of one {@link renderRetaining} call.
 */
let retained: Set<() => void> | undefined;

/**
 * @internal Stringify `result`, adding the disposers of every component it
 * renders, and of what its slots create, to `owned` instead of running them.
 * For a caller whose components outlive the string — a live session keeps
 * patching from them, and ends them when it is disposed.
 */
export function renderRetaining(
	result: TemplateResult,
	owned: Set<() => void>,
): string {
	const saved = retained;
	retained = owned;
	const slots = neverMounted();
	const outer = setOwner(slots);
	try {
		return onServer(() =>
			collectBuilt(owned, () => stringifyTemplateResult(result)),
		);
	} finally {
		setOwner(outer);
		retained = saved;
		for (const end of slots.owned ?? []) owned.add(end);
	}
}

/**
 * A navigation attribute's value, held back until it is complete.
 *
 * `href` cannot be judged one slot at a time. `href="java${'script:alert(1)'}"`
 * is safe in each half and a running script once they meet, and an array value
 * concatenates into one in the same way — so the earlier per-slot guard passed
 * both through and the server shipped live markup that the client then
 * neutralised, too late, after hydration. The client never had this problem: it
 * writes the whole value at once. The server has to hold it to get the same
 * answer.
 */
interface HeldValue {
	/** The value's markup so far. */
	markup: string;
	/** The element and attribute it belongs to, which decide how it is judged. */
	element: string;
	attribute: string;
	/** How its markup is escaped, for a value that has to be rewritten. */
	context: "quoted-value" | "unquoted-value";
	/**
	 * Has a slot contributed to it?
	 *
	 * A value made only of the template's own text is authored code, and the
	 * client does not guard those either — it only ever sees slots. Agreeing with
	 * the client matters more here than guarding a string nobody interpolated.
	 */
	fromSlot: boolean;
}

/**
 * How many templates ended anywhere but in plain text — a tag, an attribute
 * value, a `<script>` or an `<svg>` left open.
 *
 * When it moved while a slot was stringified, the template around that slot has
 * to scan its markup to know where it stands. It is the rare case, and the only
 * one: a template that ends where it began leaves the scanner of the one around
 * it where it was. Only ever counted up, so a render that throws half way can
 * make another one scan for nothing, never skip a scan it needed.
 */
let openEnds = 0;

/** Where the scanner went over a segment's static text, from where. */
interface StaticTransition {
	/** The text scanned: a segment loses a closing quote on some renders only. */
	readonly text: string;
	/**
	 * The `after` of the transition the scanner had just taken, when nothing was
	 * scanned since: reached again, `before` need not be compared field by field.
	 */
	readonly from: ScannerState | undefined;
	readonly before: ScannerState;
	readonly after: ScannerState;
}

/**
 * The last transition recorded for each segment of a template, by its prepared
 * strings — one array per template, which lives as long as the template does.
 *
 * Re-scanning every static chunk character by character at each render was 18%
 * of the CPU of a page request; the chunks never change, and neither, almost
 * always, does the state a render reaches them in.
 */
const TRANSITIONS = new WeakMap<
	readonly string[],
	(StaticTransition | undefined)[]
>();

function staticTransitions(
	strings: readonly string[],
): (StaticTransition | undefined)[] {
	let transitions = TRANSITIONS.get(strings);
	if (transitions === undefined) {
		transitions = [];
		TRANSITIONS.set(strings, transitions);
	}
	return transitions;
}

/** In the context `result` was written under — see `runInTemplateContext`. */
function stringifyTemplateResult(result: TemplateResult): string {
	// Before stringifying, so a render that throws still ends what it began.
	const lifecycle = readComponentLifecycle(result);
	if (lifecycle !== undefined && retained !== undefined) {
		for (const dispose of lifecycle.disposers) retained.add(dispose);
		for (const builder of lifecycle.builders ?? []) builder.collect(retained);
	}
	if (!hasTemplateContext(result)) return stringifyTemplate(result);
	return runInTemplateContext(result, () => stringifyTemplate(result));
}

function stringifyTemplate(result: TemplateResult): string {
	const plan = renderPlan(result.strings);
	return plan === null
		? scanTemplate(result, 0, "", new TemplateScanner())
		: followPlan(result, plan);
}

/** Render by the template's plan: nothing to scan, only values to write. */
function followPlan(result: TemplateResult, plan: RenderPlan): string {
	const { values } = result;
	let out = "";
	for (const step of plan.steps) {
		out += step.before;
		switch (step.kind) {
			case "text": {
				const ends = openEnds;
				const rendered = stringifyValue(values[step.slot], "text");
				out += rendered;
				if (openEnds !== ends) {
					// What follows does not read as the plan says any more.
					const scanner = new TemplateScanner();
					scanner.replay(scanner.snapshot(), step.state);
					scanner.consume(rendered);
					return scanTemplate(result, step.slot + 1, out + SLOT_CLOSE, scanner);
				}
				break;
			}
			case "boolean":
				if (resolveBooleanValue(values[step.slot])) out += step.markup;
				break;
			case "attribute": {
				const { whole } = step;
				if (whole === undefined) {
					out += stringifyValue(values[step.slot], "quoted-value");
					break;
				}
				const value = resolveWhole(values[step.slot], whole.style);
				if (whole.optional && isAbsent(value)) break;
				out += whole.open + stringifyWhole(value, "quoted-value") + whole.close;
				break;
			}
			case "url": {
				const { whole, texts, slots, element, attribute } = step;
				let markup = texts[0] ?? "";
				if (whole !== undefined) {
					const value = resolveOnce(values[slots[0] ?? 0]);
					if (whole.optional && isAbsent(value)) break;
					out += whole.open;
					markup += stringifyWhole(value, "quoted-value");
				} else {
					for (let k = 0; k < slots.length; k++) {
						markup += stringifyValue(values[slots[k] ?? 0], "quoted-value");
						markup += texts[k + 1] ?? "";
					}
				}
				out += guardUrlMarkup(markup, element, attribute, "quoted-value");
				if (whole !== undefined) out += whole.close;
				break;
			}
		}
	}
	if (plan.endsOpen) openEnds += 1;
	return out + plan.tail;
}

/** Does a slot that is a whole attribute value leave the attribute out? */
function isAbsent(value: unknown): boolean {
	return value === null || value === undefined || value === false;
}

/** A whole attribute value, resolved: the text of a style object for `style`. */
function resolveWhole(value: unknown, style: boolean): unknown {
	return style && isStyleObject(value)
		? styleText(value, resolveOnce)
		: resolveOnce(value);
}

/** The markup of a slot that is a whole attribute value, once resolved. */
function stringifyWhole(value: unknown, context: BindablePosition): string {
	return value === true ? "" : stringifyValue(value, context);
}

/**
 * Render with the scanner, slot by slot, from segment `start` — the templates
 * that have no plan, or the rest of one whose plan stopped holding.
 */
function scanTemplate(
	result: TemplateResult,
	start: number,
	written: string,
	scanner: TemplateScanner,
): string {
	const { values } = result;
	// Unquoted values holding a slot come back quoted, and each slot's directive
	// is read by the scanner — see `prepareTemplate`.
	const { strings, directives } = prepareTemplate(result.strings);
	let out = written;
	let held: HeldValue | undefined;
	/**
	 * A `<textarea .value="${v}">`'s text, waiting for the tag to close.
	 *
	 * A textarea has no `value` ATTRIBUTE — its value is its content — so this is
	 * the only place the server can put it, and it is past the `>`. Held until
	 * then rather than dropped: `.value` is where the refusal for a slot inside
	 * `<textarea>` sends the author, so it had better reach the markup. Without
	 * it, a server-rendered form arrived with empty fields, and a submit before
	 * hydration sent nothing.
	 */
	let pendingContent: string | undefined;
	/**
	 * An `<input .value="${v}">`'s value, waiting for the tag to close before it
	 * is checked against the input's `type`, which may still be ahead of it.
	 */
	let pendingInputValue: { value: unknown } | undefined;
	const transitions = staticTransitions(strings);
	/** The state a recorded transition left the scanner in, until it moves again. */
	let reached: ScannerState | undefined;
	/** Scan text that is not a segment's own, which no transition covers. */
	const consume = (text: string): void => {
		reached = undefined;
		scanner.consume(text);
	};

	/**
	 * Move the scanner over the static text of segment `index`, replaying the
	 * change recorded at an earlier render when it starts from the same state.
	 *
	 * Only the input of the context checks is cached, never a check: what a
	 * slot gets is decided as before, from the scanner's state, which is the
	 * state scanning the chunk again would have reached. A state that differs
	 * — a slot before it left a tag open, say — scans the chunk as the first
	 * render did, and records that.
	 */
	const consumeStatic = (text: string, index: number): void => {
		const known = transitions[index];
		if (
			known !== undefined &&
			known.text === text &&
			((reached !== undefined && known.from === reached) ||
				scanner.isAt(known.before))
		) {
			scanner.replay(known.before, known.after);
			reached = known.after;
			return;
		}
		const from = reached;
		const before = scanner.snapshot();
		scanner.consume(text);
		const after = scanner.snapshot();
		transitions[index] = { text, from, before, after };
		reached = after;
	};

	/** Emit the held value, guarded once, and go back to writing straight out. */
	const release = (): void => {
		if (held === undefined) return;
		const { markup, fromSlot, element, attribute, context } = held;
		held = undefined;
		out += fromSlot
			? guardUrlMarkup(markup, element, attribute, context)
			: markup;
	};

	/**
	 * Append markup and move the scanner with it, splitting at the boundaries of
	 * a navigation attribute's value.
	 *
	 * Whole chunks everywhere except inside such a value, where it steps
	 * character by character. It has to: one reading after a chunk cannot say
	 * WHICH value ended if another one opened behind it, and `href="/a" id="b"`
	 * arrives as a single chunk.
	 *
	 * `index` is set when `text` is the static text of that segment, which a
	 * later render may not have to scan again — see `consumeStatic`.
	 */
	const write = (text: string, index?: number): void => {
		if (text === "") return;
		if (
			(pendingContent !== undefined || pendingInputValue !== undefined) &&
			scanner.inTag
		) {
			// Step to the `>` so the content lands right after it. Character by
			// character rather than looking for the `>`, because one inside a
			// later quoted attribute value is not the end of the tag — and asking
			// the scanner is how that stays a single rule. Each character still
			// goes through `writeMarkup`: a URL attribute written after `.value` in
			// the same tag is held and judged like any other.
			for (let k = 0; k < text.length; k++) {
				writeMarkup(text.charAt(k));
				if (!scanner.inTag) {
					if (pendingInputValue !== undefined) {
						// The tag is whole: its `type` is the one the browser will read.
						assertInputValue(scanner.type, pendingInputValue.value);
						pendingInputValue = undefined;
					}
					if (pendingContent !== undefined) {
						out += pendingContent;
						pendingContent = undefined;
					}
					write(text.slice(k + 1));
					return;
				}
			}
			return;
		}
		writeMarkup(text, index);
	};

	/** Append markup outside the `.value` path: hold a URL value, or write it out. */
	const writeMarkup = (text: string, index?: number): void => {
		if (text === "") return;
		if (held !== undefined) {
			const end = scanner.valueEndIn(text);
			if (end === -1) {
				// The value runs past this chunk; all of it is value.
				consume(text);
				held.markup += text;
				return;
			}
			// The value and the character that ends it, in one step.
			consume(text.slice(0, end + 1));
			held.markup += text.slice(0, end);
			release();
			// The character that ended the value belongs after it, and the rest of
			// the chunk is ordinary markup again.
			out += text.charAt(end);
			write(text.slice(end + 1));
			return;
		}
		if (index === undefined) consume(text);
		else consumeStatic(text, index);
		const position = scanner.position;
		if (
			// A value that has opened: right after `=` it has not, and its end
			// cannot be told yet. The slots that follow an `=` are written quoted.
			(position === "quoted-value" || scanner.inUnquotedValue) &&
			isUrlAttribute(scanner.element, scanner.attribute)
		) {
			// The value opened inside this chunk, so its characters are the chunk's
			// tail and `valueLength` says how many.
			const kept = Math.max(text.length - scanner.valueLength, 0);
			out += text.slice(0, kept);
			held = {
				markup: text.slice(kept),
				fromSlot: false,
				element: scanner.element,
				attribute: scanner.attribute,
				context:
					position === "quoted-value" ? "quoted-value" : "unquoted-value",
			};
			return;
		}
		out += text;
	};

	// When a segment ends with a directive (` @click="`, ` ?disabled="`,
	// ` .value="`), we drop the directive prefix from that segment, skip
	// the matching value, and consume the closing `"` from the next
	// segment. This three-step coordination is why the loop holds a
	// `pendingClosingQuote` flag.
	// Which quote closes the directive currently being skipped, so the closing
	// one consumed is the one that was opened. Undefined when none is pending.
	let pendingClosingQuote: '"' | "'" | undefined;
	for (let i = start; i < strings.length; i++) {
		let segment = strings[i] ?? "";
		if (pendingClosingQuote !== undefined) {
			segment =
				pendingClosingQuote === '"'
					? segment.replace(/^"/, "")
					: segment.replace(/^'/, "");
			pendingClosingQuote = undefined;
		}
		// Both quote styles. Matching only `="` left `@click='${handler}'`
		// unrecognised, so the handler fell through to `stringifyValue`, which
		// CALLED it — a client event handler running on the server, its return
		// value written into the HTML, and any exception swallowed.
		const directiveMatch = i < values.length ? directives[i] : undefined;
		const skipValue = directiveMatch !== undefined;
		// Set when the skipped directive is a boolean attribute, which — unlike
		// the other two — still has markup to emit. See below.
		let booleanAttrName: string | undefined;
		// Set when the skipped directive is `.value`. WHICH element it belongs to is
		// read after the segment is written, not here: until the scanner has
		// consumed `<textarea `, it does not know what tag this is.
		let valueDirective = false;
		// Set for any `.prop`, checked once the segment is written for the same
		// reason: whether `.textContent` is harmless depends on the element.
		let propertyName: string | undefined;
		if (directiveMatch !== undefined) {
			const { name: directive, quote, spelling } = directiveMatch;
			segment = segment.slice(0, segment.length - spelling.length);
			// `?disabled=${x}` is HTML STATE, not a client-only binding.
			// `@click` is a listener and `.value` a DOM property: neither
			// exists until the runtime binds it, so dropping them is right.
			// A boolean attribute is different — the browser acts on it while
			// parsing. Skipping it too made the server contradict the very
			// first client render: a `?hidden` panel arrived visible and
			// blinked away once hydration caught up.
			if (directive.startsWith("?")) booleanAttrName = directive.slice(1);
			if (directive.startsWith(".")) propertyName = directive.slice(1);
			// `.value` is the one property with a server-side spelling, and it
			// differs by element: an `<input>` carries it as an attribute, a
			// `<textarea>` as its content. Every other `.prop` stays client-only —
			// it has no markup to be written into.
			valueDirective = directive === ".value";
			// Only a quoted directive leaves a closing quote to swallow.
			pendingClosingQuote = quote === "" ? undefined : quote;
		}
		write(segment, i);
		if (propertyName !== undefined) {
			// Refused here too, though the server writes no `.prop` but `.value`: a
			// template must not render on one path and throw on the other.
			assertBindableProperty(scanner.element, propertyName);
		}
		if (booleanAttrName !== undefined && i < values.length) {
			// Present-and-empty when truthy, absent otherwise — byte-for-byte
			// what applyBooleanAttrSlot writes on the client, so hydration
			// re-applying the effect is a no-op instead of a correction.
			if (resolveBooleanValue(values[i])) write(` ${booleanAttrName}=""`);
		}
		if (valueDirective && i < values.length) {
			const valueElement = scanner.element;
			if (valueElement === "input") {
				// Resolved once, here, so the check and the markup read one value.
				const value = resolveOnce(values[i]);
				write(` value="${stringifyValue(value, "quoted-value")}"`);
				pendingInputValue = { value };
			} else if (valueElement === "textarea") {
				// Escaped for text, not for an attribute, and emitted once the tag
				// closes — see `pendingContent`.
				pendingContent = stringifyValue(values[i], "text", false);
			}
		}
		if (i < values.length && !skipValue) {
			const value = values[i];
			const position = assertBindable(scanner);
			const closer =
				position === "text"
					? undefined
					: wholeValueCloser(segment, scanner, strings[i + 1] ?? "");
			if (closer !== undefined) {
				// The slot IS the value, so it decides whether the attribute exists
				// at all — the rule the client applies (`applyAttrSlot`).
				// `motion` and `scroll-y` are client bindings (motion values), not
				// attributes: nothing of them goes in the markup.
				const binding =
					scanner.attribute === "motion" || scanner.attribute === "scroll-y";
				const resolved = binding
					? null
					: resolveWhole(value, scanner.attribute === "style");
				const spelled = isAbsent(resolved)
					? attributeSpelling(segment, scanner.attribute)
					: undefined;
				if (spelled !== undefined && out.endsWith(spelled)) {
					// Left out, name and all — written empty, it stayed in the DOM,
					// since a static value is never replayed at hydration.
					out = out.slice(0, out.length - spelled.length);
					held = undefined;
					scanner.discardAttribute();
					if (closer !== "") pendingClosingQuote = closer;
				} else {
					if (held !== undefined) held.fromSlot = true;
					write(stringifyWhole(resolved, position));
				}
			} else if (position !== "text") {
				if (held !== undefined) held.fromSlot = true;
				// Escaped for its context; the URL decision waits for the whole
				// value, in `release`.
				write(stringifyValue(value, position));
			} else {
				// Text-region slot — ALWAYS wrap in boundary markers so the SSR
				// node structure matches the client template, which keeps exactly
				// ONE comment node per slot. An inlined value otherwise MERGES
				// with adjacent static text or sibling values when the browser
				// parses the SSR HTML (`<p>Hello ${x}!</p>` → ONE text node, not
				// three), dropping the node count and desyncing the slot AND every
				// following sibling binding (text, attr, event). Hydration
				// collapses each `<!--$-->…<!--/$-->` range back to one node
				// (collapseMarkerRanges) so paths align exactly; the range also
				// anchors scalar text updates and nested-template swaps. Same
				// part-marker approach as lit-html / Solid.
				const ends = openEnds;
				const rendered = stringifyValue(value, "text");
				// The markers are aurora's own and must stay invisible to the
				// scanner, so they go straight out rather than through `write`.
				// A text slot is never inside a held value anyway.
				out += SLOT_OPEN;
				out += rendered;
				out += SLOT_CLOSE;
				// A nested template's markup moves the scanner only if it was left
				// open, or if it reads differently here than on its own: inside an
				// `<svg>`. Escaped text holds no `<` and never does.
				if (openEnds !== ends || !scanner.inPlainText) consume(rendered);
			}
		}
	}
	// A template that ends inside an attribute value — `<a href="${x}` with no
	// closing quote — still has to emit what it held, guarded.
	release();
	if (!scanner.inPlainText) openEnds += 1;
	return out;
}

/**
 * Undo exactly the escapes written above, and nothing else.
 *
 * NOT an HTML entity decoder, and it must not be mistaken for one. It exists so
 * the URL check reads a held value the way the browser will: `escapeUnquotedAttr`
 * writes a tab as `&#9;`, the browser decodes it and then strips it while
 * resolving the scheme, so `java<TAB>script:` checked against the MARKUP would
 * read as the harmless literal `java&#9;script:` and sail through.
 *
 * It covers what this module emits. An exotic named entity the template author
 * typed by hand is left alone, and that is the right boundary: the static text
 * of a template is authored code, not data — for it to matter, the author would
 * have to spell half the attack themselves.
 */
const OWN_ESCAPES: ReadonlyArray<readonly [string, string]> = [
	["&quot;", '"'],
	["&#39;", "'"],
	["&lt;", "<"],
	["&gt;", ">"],
	["&#32;", " "],
	["&#9;", "\t"],
	["&#10;", "\n"],
	["&#13;", "\r"],
	["&#12;", "\f"],
	["&#47;", "/"],
	["&#61;", "="],
	["&#96;", "`"],
	// Last, mirroring `escapeAttr`, which writes `&` first. Undoing it earlier
	// would let `&amp;#9;` — an author's literal `&#9;` — decode to a tab.
	["&amp;", "&"],
];

/** A URL value a slot is part of, made inert if it has to be. */
function guardUrlMarkup(
	markup: string,
	element: string,
	attribute: string,
	context: "quoted-value" | "unquoted-value",
): string {
	if (!needsNeutralising(markup, element, attribute)) return markup;
	if (!isUrlList(element, attribute)) return UNSAFE_URL_PREFIX + markup;
	// Each unsafe item has to be prefixed, so the value is rebuilt — from what
	// the escapes stand for, escaped again for where it sits.
	const value = neutralizeUrlValue(
		element,
		attribute,
		decodeOwnEscapes(markup),
	);
	return context === "quoted-value"
		? escapeAttr(value)
		: escapeUnquotedAttr(value);
}

/**
 * Does this held value have to be made inert?
 *
 * The two cheap tests come first and carry almost every call. A scheme needs a
 * `:`, and the only way one can hide from a plain reading is inside a character
 * reference, which needs an `&` — so a value with neither cannot be unsafe, and
 * that is what `/items/42` looks like. Without this, every link on the page paid
 * for thirteen passes of {@link decodeOwnEscapes} plus a scheme comparison, and a
 * page of four hundred links rendered 57% slower for it.
 */
function needsNeutralising(
	markup: string,
	element: string,
	attribute: string,
): boolean {
	if (!markup.includes(":") && !markup.includes("&")) return false;
	return isUnsafeUrlValue(element, attribute, decodeOwnEscapes(markup));
}

function decodeOwnEscapes(markup: string): string {
	let out = markup;
	for (const [encoded, decoded] of OWN_ESCAPES) {
		out = out.replaceAll(encoded, decoded);
	}
	return out;
}

/**
 * Read a boolean attribute's value the way the client reads it: a signal or a
 * reactive expression is called ONCE, then coerced. One level is not an
 * approximation — `applyBooleanAttrSlot` does exactly the same, so a signal
 * that returns a signal is truthy on both sides.
 */
function resolveBooleanValue(value: unknown): boolean {
	if (isSignal(value) || typeof value === "function") {
		try {
			return Boolean(readValue(value));
		} catch {
			// Same fail-soft as stringifyValue: an expression that throws
			// server-side leaves the attribute off and lets the client effect
			// decide once it has a real DOM to read.
			return false;
		}
	}
	return Boolean(value);
}

/**
 * Read a slot's value the way the client does before it writes one: a signal or
 * a reactive expression is called once. Fail-soft, as everywhere on the server:
 * an expression that throws reads as absent and leaves the client to decide.
 */
function resolveOnce(value: unknown): unknown {
	try {
		if (isSignal(value)) return value();
		if (typeof value === "function") {
			const resolved: unknown = Reflect.apply(value, undefined, []);
			return resolved;
		}
	} catch {
		return undefined;
	}
	return value;
}

/**
 * `markup` says whether a nested template may be written as markup: only in a
 * text region, which is why it defaults to that. A textarea's `.value` is text
 * escaped for text, and still no place for markup.
 */
function stringifyValue(
	value: unknown,
	context: BindablePosition,
	markup: boolean = context === "text",
): string {
	// Text first: it is most of what a page is made of.
	if (typeof value === "string") return escapeFor(value, context);
	if (typeof value === "number") return String(value);
	if (value === null || value === undefined || value === false) return "";
	// "true", as the client writes it into a value it joins with static text or
	// assigns to `.value`. A slot that is the whole value is handled before this.
	if (value === true) return "true";
	if (isSignal(value)) return stringifyValue(value(), context, markup);
	if (typeof value === "function") {
		// A function here is a reactive expression — `class="${() => …}"` in an
		// attribute, `${() => …}` in text — and is evaluated eagerly
		// server-side. Directive values (`@click`, `?disabled`, `.prop`) never
		// reach this point: the scanner skips them, whatever quoting they use.
		// Only the call is fail-soft — a refusal of what it returned is not a
		// render error to swallow.
		let resolved: unknown;
		try {
			resolved = Reflect.apply(value, undefined, []);
		} catch {
			return "";
		}
		return stringifyValue(resolved, context, markup);
	}
	if (Array.isArray(value)) {
		let out = "";
		for (const item of value) out += stringifyValue(item, context, markup);
		return out;
	}
	if (isTemplateResult(value)) {
		if (!markup) assertNotMarkup(value);
		return stringifyTemplateResult(value);
	}
	// Plain value — escaped for the context it is written into. The URL decision
	// is NOT made here: it needs the whole attribute value, and only the caller
	// has that, once it has held the value to its end.
	return escapeFor(String(value), context);
}

function escapeFor(text: string, context: BindablePosition): string {
	if (context === "text") return escapeText(text);
	return context === "quoted-value"
		? escapeAttr(text)
		: escapeUnquotedAttr(text);
}

/** What to write for a character, by its code. All of them are below `?`. */
type References = ReadonlyMap<number, string>;

const TEXT_REFERENCES: References = new Map([
	[38, "&amp;"],
	[60, "&lt;"],
	[62, "&gt;"],
]);

const ATTRIBUTE_REFERENCES: References = new Map([
	...TEXT_REFERENCES,
	[34, "&quot;"],
	[39, "&#39;"],
	// A raw CR in an attribute value does not survive being parsed: the
	// tokenizer normalises it to a newline, so the DOM built from this
	// markup held a different string than the one the client's
	// `setAttribute` wrote, and hydration reported a mismatch on a value
	// that was never wrong. A character reference is decoded after that
	// normalisation, which is how a CR is kept.
	[13, "&#13;"],
]);

/** Write `s` with references, in one pass from the first character that needs one. */
function escapeFrom(s: string, first: number, references: References): string {
	let out = "";
	let from = 0;
	for (let at = first; at < s.length; at++) {
		const code = s.charCodeAt(at);
		if (code > 62) continue;
		const reference = references.get(code);
		if (reference === undefined) continue;
		out += s.slice(from, at) + reference;
		from = at + 1;
	}
	return out + s.slice(from);
}

function escapeText(s: string): string {
	const first = s.search(/[&<>]/);
	return first === -1 ? s : escapeFrom(s, first, TEXT_REFERENCES);
}

function escapeAttr(s: string): string {
	// Escape BOTH quote styles: the engine doesn't force double-quoted
	// attributes (the classifier only tracks `<`/`>`), so a template author
	// writing `id='${x}'` must still be safe — without escaping `'` a value
	// like `' onmouseover='alert(1)` would break out of a single-quoted
	// attribute. `>` isn't strictly required inside a quoted value but is
	// escaped to stay safe under stray scanners that hunt tag boundaries
	// before resolving the quote context.
	const first = s.search(/[&<>"'\r]/);
	return first === -1 ? s : escapeFrom(s, first, ATTRIBUTE_REFERENCES);
}

/**
 * Escape a value being written into an UNQUOTED attribute — `<img src=${url}>`.
 *
 * `escapeAttr` is not enough here, and the gap was a hole. It escapes the two
 * quote characters, which is exactly what protects a quoted value and does
 * nothing at all for a value with no quotes around it: the HTML tokenizer ends
 * an unquoted value at the first whitespace character, so `x onerror=alert(1)`
 * came out of the server as `src=x onerror=alert(1)` — one attribute in, two
 * attributes out, the second one a handler. The client renderer was never
 * affected; it normalises the value into a single quoted attribute, so this was
 * the server contradicting it as well as injecting.
 *
 * The fix is to encode the characters that can END the value rather than the
 * ones that can end a quoted one. Character references ARE decoded in the
 * unquoted attribute value state, so `&#32;` reaches the DOM as a space and the
 * attribute keeps the value it was given — byte-different from the client's
 * markup, identical once parsed, which is what hydration compares.
 *
 * `>` and `/` are in the set for the same reason as the whitespace: `>` ends the
 * tag, and a trailing `/` merges with the `>` of a self-closing void element and
 * silently joins the value. `=` and a backtick are parse errors rather than
 * terminators, encoded because the value is hostile by assumption and it costs
 * nothing.
 */
const UNQUOTED_ESCAPES: ReadonlyMap<string, string> = new Map([
	[" ", "&#32;"],
	["\t", "&#9;"],
	["\n", "&#10;"],
	["\r", "&#13;"],
	["\f", "&#12;"],
	["/", "&#47;"],
	["=", "&#61;"],
	["`", "&#96;"],
]);

function escapeUnquotedAttr(s: string): string {
	let out = "";
	// escapeAttr first, so `&` is encoded once and before these expansions add
	// their own — otherwise `&#32;` would come back out as `&amp;#32;`.
	for (const char of escapeAttr(s)) out += UNQUOTED_ESCAPES.get(char) ?? char;
	return out;
}

// VOID_ELEMENTS exported for downstream tooling (hydration heuristics).
export { VOID_ELEMENTS };

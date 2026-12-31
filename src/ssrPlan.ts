/**
 * What a template's static text decides, read once for the server.
 *
 * Everything the server asks the scanner about a slot — text or attribute, which
 * element, quoted how, a URL or not, refused or not — comes from the template's
 * own strings, never from a value. So the answers are kept as a list of steps,
 * and a render only joins text and values.
 *
 * The exceptions have no plan, and `ssr.ts` renders them with the scanner, slot
 * by slot: a slot aurora refuses (the refusal is thrown from there), `.value`
 * (checked against a `type` that may be a value), `motion` and `scroll-y`, a
 * text slot inside `<svg>` or `<math>`, a directive glued to what follows it.
 * One more is only known at render time: a nested template that leaves a tag
 * open. The step then hands over to the scanner from its `state`.
 */

import {
	assertBindable,
	assertBindableProperty,
	prepareTemplate,
	type ScannerState,
	TemplateScanner,
} from "./templateScanner.js";
import { isUrlAttribute } from "./urlGuard.js";

/** Boundary-marker comment payloads (kept in sync with hydrate.ts). */
export const SLOT_OPEN = "<!--$-->";
export const SLOT_CLOSE = "<!--/$-->";

/** A slot in a text region. */
export interface TextStep {
	readonly kind: "text";
	/** The markup before the value. */
	readonly before: string;
	readonly slot: number;
	/** Where the scanner stands at the slot, to go on from if it has to. */
	readonly state: ScannerState;
}

/** A `?name` binding. */
export interface BooleanStep {
	readonly kind: "boolean";
	readonly before: string;
	readonly slot: number;
	/** What a truthy value writes. */
	readonly markup: string;
}

/** A slot in an attribute value that needs nothing but escaping. */
export interface AttributeStep {
	readonly kind: "attribute";
	readonly before: string;
	readonly slot: number;
	/** Set when the slot is the whole value. */
	readonly whole: WholeValue | undefined;
}

/** A navigation attribute's value, judged once it is complete. */
export interface UrlStep {
	readonly kind: "url";
	readonly before: string;
	readonly element: string;
	readonly attribute: string;
	/** The value: `texts[0]`, slot, `texts[1]`, slot, … */
	readonly texts: readonly string[];
	readonly slots: readonly number[];
	readonly whole: WholeValue | undefined;
}

/** A slot that is all of its attribute's value, so decides whether it exists. */
interface WholeValue {
	/** From the whitespace before the name to the opening quote. */
	readonly open: string;
	readonly close: string;
	/** Can the attribute be left out, name and all? */
	readonly optional: boolean;
	/** Is it a `style`, which takes an object too? */
	readonly style: boolean;
}

export type RenderStep = TextStep | BooleanStep | AttributeStep | UrlStep;

export interface RenderPlan {
	readonly steps: readonly RenderStep[];
	/** The markup after the last slot. */
	readonly tail: string;
	/** Does the template end anywhere but in plain text? */
	readonly endsOpen: boolean;
}

const PLANS = new WeakMap<readonly string[], RenderPlan | null>();

/** The plan of a template, by its strings, or null when it has none. */
export function renderPlan(strings: readonly string[]): RenderPlan | null {
	let plan = PLANS.get(strings);
	if (plan === undefined) {
		plan = readPlan(strings);
		PLANS.set(strings, plan);
	}
	return plan;
}

function readPlan(source: readonly string[]): RenderPlan | null {
	const { strings, directives } = prepareTemplate(source);
	const scanner = new TemplateScanner();
	const steps: RenderStep[] = [];
	/** Markup read since the last step. */
	let text = "";
	let url:
		| {
				before: string;
				element: string;
				attribute: string;
				texts: string[];
				slots: number[];
				whole: WholeValue | undefined;
		  }
		| undefined;
	/** The quote the next segment opens with, already accounted for. */
	let swallow = "";
	let afterDirective = false;

	/** Read static markup, and hold a URL value it ends in. */
	const read = (markup: string): void => {
		let rest = markup;
		if (url !== undefined) {
			const end = scanner.valueEndIn(rest);
			const value = end === -1 ? rest : rest.slice(0, end);
			url.texts[url.texts.length - 1] += value;
			scanner.consume(value);
			if (end === -1) return;
			steps.push({ kind: "url", ...url });
			url = undefined;
			rest = rest.slice(end);
		}
		scanner.consume(rest);
		if (
			scanner.position === "quoted-value" &&
			isUrlAttribute(scanner.element, scanner.attribute)
		) {
			const from = Math.max(rest.length - scanner.valueLength, 0);
			url = {
				before: text + rest.slice(0, from),
				element: scanner.element,
				attribute: scanner.attribute,
				texts: [rest.slice(from)],
				slots: [],
				whole: undefined,
			};
			text = "";
			return;
		}
		text += rest;
	};

	for (const [i, raw] of strings.entries()) {
		let segment = raw;
		if (swallow !== "") {
			if (!segment.startsWith(swallow)) return null;
			segment = segment.slice(swallow.length);
			swallow = "";
		}
		// `?a="${x}"b="1"`: what `b` is read as depends on whether `a` was written.
		if (afterDirective && !/^[\t\n\f\r />]/.test(segment)) return null;
		afterDirective = false;
		if (i === strings.length - 1) {
			read(segment);
			break;
		}

		const directive = directives[i];
		if (directive !== undefined) {
			const { name, quote, spelling } = directive;
			if (quote === "" || name === ".value") return null;
			read(segment.slice(0, segment.length - spelling.length));
			swallow = quote;
			afterDirective = true;
			if (name.startsWith("?")) {
				const markup = ` ${name.slice(1)}=""`;
				steps.push({ kind: "boolean", before: text, slot: i, markup });
				text = "";
			} else if (
				name.startsWith(".") &&
				refuses(() => assertBindableProperty(scanner.element, name.slice(1)))
			) {
				return null;
			}
			continue;
		}

		read(segment);
		if (refuses(() => assertBindable(scanner))) return null;
		if (scanner.position === "text") {
			if (!scanner.inPlainText) return null;
			const state = scanner.snapshot();
			steps.push({ kind: "text", before: text + SLOT_OPEN, slot: i, state });
			text = SLOT_CLOSE;
			continue;
		}
		if (scanner.position !== "quoted-value") return null;
		if (scanner.attribute === "motion" || scanner.attribute === "scroll-y") {
			return null;
		}
		const close = wholeValueCloser(segment, scanner, strings[i + 1] ?? "");
		let whole: WholeValue | undefined;
		if (close !== undefined) {
			const open = attributeSpelling(segment, scanner.attribute);
			whole = {
				open: open ?? "",
				close,
				optional: open !== undefined,
				style: scanner.attribute === "style",
			};
		}
		const written = url === undefined ? text : url.before;
		const open = whole?.open ?? "";
		if (!written.endsWith(open)) return null;
		const before = written.slice(0, written.length - open.length);
		// Any value reads the same: only a `type` is kept, and only `.value` asks.
		scanner.consume("x");
		if (url !== undefined) {
			url.before = before;
			url.slots.push(i);
			url.texts.push("");
			url.whole = whole;
			if (whole !== undefined) {
				steps.push({ kind: "url", ...url });
				url = undefined;
			}
		} else {
			steps.push({ kind: "attribute", before, slot: i, whole });
			text = "";
		}
		if (whole !== undefined) {
			scanner.consume(whole.close);
			swallow = whole.close;
		}
	}
	if (url !== undefined) {
		// The template ends inside the value. Made of its own text alone, that is
		// authored markup; with a slot in it, the scanner's to hold and to judge.
		if (url.slots.length > 0) return null;
		text = url.before + url.texts.join("");
	}
	return { steps, tail: text, endsOpen: !scanner.inPlainText };
}

function refuses(check: () => void): boolean {
	try {
		check();
		return false;
	} catch {
		return true;
	}
}

/**
 * The quote that closes an attribute value made of this one slot — `""` for an
 * unquoted one — or undefined when the slot is only part of the value.
 *
 * The client tells the two apart by parsing (`html.ts`): a value that is exactly
 * the slot's placeholder is a whole-value slot, anything else is joined with its
 * static text. Here that is the value opening in the segment before, with
 * nothing in it yet, and ending at the very start of the one after.
 */
export function wholeValueCloser(
	segment: string,
	scanner: TemplateScanner,
	next: string,
): '"' | "'" | "" | undefined {
	// An empty segment is a slot right after another one: the value opened before.
	if (segment === "" || scanner.valueLength !== 0) return undefined;
	if (scanner.position === "quoted-value") {
		// Nothing consumed since the value opened, so the segment ends on its quote.
		const quote = segment.charAt(segment.length - 1);
		if (quote !== '"' && quote !== "'") return undefined;
		return next.startsWith(quote) ? quote : undefined;
	}
	const first = next.charAt(0);
	return first === ">" || /^[\t\n\f\r ]$/.test(first) ? "" : undefined;
}

/**
 * How `attribute` was spelled at the end of `segment`, from the whitespace
 * before its name to its opening quote — or undefined if the segment does not
 * end that way.
 */
export function attributeSpelling(
	segment: string,
	attribute: string,
): string | undefined {
	const match = segment.match(
		/[\t\n\f\r ]*([^\t\n\f\r "'>/=]+)[\t\n\f\r ]*=[\t\n\f\r ]*["']?$/,
	);
	if (match === null) return undefined;
	return match[1]?.toLowerCase() === attribute ? match[0] : undefined;
}

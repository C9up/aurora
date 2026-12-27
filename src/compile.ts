/// <reference lib="dom" preserve="true" />
// This file uses browser globals. The reference pulls the DOM lib in for
// THIS file whatever `lib` the consumer configured, so a Node app
// typechecking against our sources does not trip over `window` —
// `types: "./src/index.ts"` means every consumer reads them.
/**
 * The DOM template compiler: turns the strings of an `html` template into a
 * parsed `<template>` element plus its slot descriptors, cached per strings
 * array.
 *
 * Only the DOM renderer and hydration use it. It lives apart from the `html`
 * tag so that the tag, and the host-free core built on it
 * (`@c9up/aurora/core`), never pull a module that reaches for `document`:
 * a native renderer reads the same `TemplateResult` and builds native views
 * instead.
 */

import { E_AURORA_INTERNAL } from "./errors.js";
import { isCommentNode, isElementNode } from "./nodes.js";
import {
	assertBindable,
	assertBindableAttribute,
	assertBindableProperty,
	prepareTemplate,
	TemplateScanner,
} from "./templateScanner.js";

import type {
	AttrSlot,
	BooleanAttrSlot,
	EventSlot,
	NodePath,
	PropSlot,
	Slot,
	Template,
	TextSlot,
	Walk,
} from "./types.js";
import { isUrlAttribute } from "./urlGuard.js";

const TEMPLATE_CACHE = new WeakMap<TemplateStringsArray, Template>();

/** Sentinel inserted at every `${...}` site. Read back during the walk. */
const MARKER = "__aurora_slot_";

/** Marker comment that takes a child slot inside a text region. */
const TEXT_NODE_MARKER = `<!--${MARKER}-->`;

/** Markup-friendly placeholder for slots inside attribute values. */
function attrPlaceholder(i: number): string {
	return `${MARKER}${i}__`;
}

/**
 * Build the HTML string + remember which slots landed where. The classifier
 * runs on the concatenated string; once we know each slot is either a
 * text-region slot or an attribute-region slot, we emit the correct
 * placeholder so the DOM parser doesn't choke (e.g. a `<!---->` comment
 * cannot live inside an attribute value).
 */
interface RawSlot {
	region: "text" | "attribute";
}

function classifySlots(strings: readonly string[]): RawSlot[] {
	const result: RawSlot[] = [];
	const scanner = new TemplateScanner();
	for (let i = 0; i < strings.length - 1; i++) {
		const segment = strings[i];
		// `i` is bounded by the loop; naming the miss is what carries that
		// bound into the scan.
		if (segment === undefined) continue;
		scanner.consume(segment);
		result.push({ region: regionOf(scanner) });
	}
	return result;
}

/**
 * Map a scanned position onto what this path can do with it. The two name
 * positions no path can bind are refused by {@link assertBindable}, which owns
 * the reasons; everything else is either a text region or an attribute region,
 * which is the only distinction {@link buildMarkup} needs.
 */
function regionOf(scanner: TemplateScanner): "text" | "attribute" {
	return assertBindable(scanner) === "text" ? "text" : "attribute";
}

/**
 * Build the HTML markup to feed the `<template>` element.
 *
 * Slots in text regions are replaced with a `<!--__aurora_slot_-->` comment
 * that survives DOM parsing. Slots in attribute regions are replaced with a
 * unique string token like `__aurora_slot_3__` that the post-parse walk
 * detects when scanning attribute values.
 */
function buildMarkup(
	strings: readonly string[],
	classification: readonly RawSlot[],
): string {
	let out = strings[0] ?? "";
	for (const [i, slot] of classification.entries()) {
		out += slot.region === "text" ? TEXT_NODE_MARKER : attrPlaceholder(i);
		out += strings[i + 1] ?? "";
	}
	return out;
}

/**
 * Walk the parsed fragment and collect a slot descriptor for every
 * placeholder we emitted. The walk is depth-first, child-by-child, and
 * records the integer path so `render()` can re-walk a clone without any
 * string parsing.
 */
/**
 * The property name as the AUTHOR wrote it, for a `.prop` binding.
 *
 * `attr.name` comes from the parsed template, and the HTML parser lowercases
 * every attribute name — so `.textContent="${x}"` arrived as `.textcontent` and
 * the renderer set an own property of that name on the element. `textContent`
 * stayed empty, `className` stayed empty, and nothing warned: the binding wrote
 * SOMETHING, just not the property anyone asked for. `.value` worked only because
 * it is already lowercase, which is why the documented example never showed it.
 *
 * The case survives in the template's own text, so that is where it is read
 * from — located by the slot number in the placeholder rather than by counting,
 * so it cannot drift from the walk's order, and read by the same scanner that
 * finds the server's directives.
 */
function writtenPropertyName(
	attr: Attr,
	strings: readonly string[],
): string | undefined {
	const marker = /__aurora_slot_(\d+)__/.exec(attr.value);
	const index =
		marker === undefined || marker === null ? -1 : Number(marker[1]);
	const directive = prepareTemplate(strings).directives[index];
	return directive?.name.startsWith(".") ? directive.name.slice(1) : undefined;
}

function collectSlots(
	root: HTMLTemplateElement,
	classification: readonly RawSlot[],
	strings: readonly string[],
): Slot[] {
	const slots: Slot[] = [];
	let slotIndex = 0;

	// Classify one marker-bearing attribute into slot(s): `@event`, `?boolean`,
	// `.prop`, or a (possibly multi-slot) regular attribute. Pushes the slot(s)
	// and queues the attribute for removal from the inert template.
	function classifyAttribute(
		attr: Attr,
		path: number[],
		toRemove: string[],
	): void {
		const value = attr.value;
		if (!value.includes(MARKER)) return;
		const localPath = [...path];
		if (attr.name.startsWith("@")) {
			const slot: EventSlot = {
				kind: "event",
				path: localPath,
				event: attr.name.slice(1),
			};
			slots.push(slot);
			slotIndex++;
			toRemove.push(attr.name);
			return;
		}
		if (attr.name.startsWith("?")) {
			const slot: BooleanAttrSlot = {
				kind: "boolean-attr",
				path: localPath,
				name: attr.name.slice(1),
			};
			slots.push(slot);
			slotIndex++;
			toRemove.push(attr.name);
			return;
		}
		if (attr.name.startsWith(".")) {
			// The parsed name is lowercased; the template's text is not.
			const name = writtenPropertyName(attr, strings) ?? attr.name.slice(1);
			assertBindableProperty(attr.ownerElement?.localName ?? "", name);
			const slot: PropSlot = { kind: "prop", path: localPath, name };
			slots.push(slot);
			slotIndex++;
			toRemove.push(attr.name);
			return;
		}
		// Asked again with the names the parser gave: a scanner that misread the
		// tag would have let the slot through, and the browser's reading is the
		// one that runs.
		const element = attr.ownerElement?.localName ?? "";
		assertBindableAttribute(element, attr.name);
		const url = isUrlAttribute(element, attr.name);
		// Regular attribute — may host one or more slots inline with static text.
		// Strip the placeholder version (the renderer re-applies via setAttribute)
		// so the inert template never carries the `__aurora_slot_0__` artefact.
		const parts = value.split(/__aurora_slot_(\d+)__/);
		// Even indices = static text, odd = slot indices. One slot with no
		// surrounding static text → a "pure" attr slot; else carry static parts.
		if (parts.length === 3 && parts[0] === "" && parts[2] === "") {
			const slot: AttrSlot = {
				kind: "attr",
				path: localPath,
				name: attr.name,
				url,
			};
			slots.push(slot);
			slotIndex++;
		} else {
			// Multi-slot attribute. Each slot points at the same `staticParts`
			// array; consumers re-join on every update.
			const staticParts: string[] = [];
			const slotCountInThisAttr = (parts.length - 1) / 2;
			for (let i = 0; i < parts.length; i += 2) {
				staticParts.push(parts[i] ?? "");
			}
			for (let i = 0; i < slotCountInThisAttr; i++) {
				const slot: AttrSlot = {
					kind: "attr",
					path: localPath,
					name: attr.name,
					staticParts,
					staticPartIndex: i,
					url,
				};
				slots.push(slot);
				slotIndex++;
			}
		}
		toRemove.push(attr.name);
	}

	function visit(node: Node, path: number[]): void {
		// Process children FIRST in reverse so a comment-marker we're about
		// to remove never invalidates the index of a later sibling. But text
		// slots also bring the node into existence — handle them with a
		// stable path captured up front.
		if (isCommentNode(node)) {
			const data = node.data;
			if (data === MARKER) {
				const cls = classification[slotIndex];
				if (cls === undefined) return;
				if (cls.region !== "text") {
					throw new E_AURORA_INTERNAL([
						`internal classification mismatch at slot ${slotIndex}`,
					]);
				}
				const slot: TextSlot = { kind: "text", path: [...path] };
				slots.push(slot);
				slotIndex++;
			}
			return;
		}
		if (isElementNode(node)) {
			const el = node;
			// Scan attributes — multiple slots can share one attribute.
			// Collect attrs to remove AFTER iteration (mutating during it
			// shifts indices on some DOM implementations).
			const toRemove: string[] = [];
			for (const attr of Array.from(el.attributes)) {
				classifyAttribute(attr, path, toRemove);
			}
			for (const name of toRemove) el.removeAttribute(name);
		}
		// Recurse into children with their indices.
		let childIndex = 0;
		let child = node.firstChild;
		while (child) {
			const nextSibling: ChildNode | null = child.nextSibling;
			visit(child, [...path, childIndex]);
			child = nextSibling;
			childIndex++;
		}
	}

	visit(root.content, []);
	return slots;
}

/**
 * Elements that only ever exist inside `<svg>`.
 *
 * Names shared with HTML — `a`, `title`, `style`, `script`, `text` in some
 * dialects — are deliberately absent: seeing one says nothing about which
 * namespace was meant, and guessing wrong would move an ordinary anchor into
 * SVG.
 */
const SVG_ONLY = new Set([
	"animate",
	"animatemotion",
	"animatetransform",
	"circle",
	"clippath",
	"defs",
	"desc",
	"ellipse",
	"feblend",
	"fecolormatrix",
	"fegaussianblur",
	"femerge",
	"feoffset",
	"filter",
	"foreignobject",
	"g",
	"image",
	"line",
	"lineargradient",
	"marker",
	"mask",
	"path",
	"pattern",
	"polygon",
	"polyline",
	"radialgradient",
	"rect",
	"stop",
	"svg",
	"symbol",
	"tspan",
	"use",
]);

/**
 * Whether this markup is SVG content that lost its `<svg>` ancestor.
 *
 * A template compiled on its own — `html\`<path/><path/>\``, the body of an
 * icon helper — is parsed with no parent, and the HTML parser has no
 * self-closing tag for an unknown element: the second `<path>` becomes a CHILD
 * of the first, in the XHTML namespace. Nothing throws and nothing is logged;
 * the icon is simply invisible, because `<path>` in the wrong namespace paints
 * nothing. Parsing the same markup inside an `<svg>` makes the parser apply
 * foreign-content rules and produce the two siblings that were written.
 *
 * `<svg>` itself is excluded: the parser already handles it when it is the root
 * of the markup, and wrapping one in another would nest them.
 */
function isOrphanedSvgContent(root: HTMLTemplateElement): boolean {
	const elements = Array.from(root.content.childNodes).filter(
		(node): node is Element => node.nodeType === 1,
	);
	if (elements.length === 0) return false;
	return elements.every((el) => {
		const name = el.localName.toLowerCase();
		return name !== "svg" && SVG_ONLY.has(name);
	});
}

function compile(strings: TemplateStringsArray): Template {
	const classification = classifySlots(strings);
	const markup = buildMarkup(strings, classification);
	let tpl = document.createElement("template");
	tpl.innerHTML = markup;

	if (isOrphanedSvgContent(tpl)) {
		// Re-parsed with the ancestor the markup was written for, then lifted
		// back out: the nodes keep the SVG namespace they were given, and the
		// slot paths below are collected against the shape that will actually
		// be cloned.
		const wrapper = document.createElement("template");
		wrapper.innerHTML = `<svg>${markup}</svg>`;
		const svg = wrapper.content.firstElementChild;
		if (svg !== null) {
			tpl = document.createElement("template");
			while (svg.firstChild) tpl.content.appendChild(svg.firstChild);
		}
	}

	const slots = collectSlots(tpl, classification, strings);
	return {
		element: tpl,
		stamp: undefined,
		slots,
		walk: planWalk(tpl.content, slots),
	};
}

/** @internal What a render clones (see {@link Template.stamp}). */
export function stampOf(tpl: Template): Element | DocumentFragment {
	if (tpl.stamp !== undefined) return tpl.stamp;
	const { content } = tpl.element;
	const { root } = tpl.walk;
	// Copied within the template's inert document: no custom element starts here.
	const stamp = content.ownerDocument.importNode(root ?? content, true);
	for (const slot of tpl.slots) {
		if (slot.kind !== "text") continue;
		let node: Node | undefined = stamp;
		for (const step of root === undefined ? slot.path : slot.path.slice(1)) {
			node = node?.childNodes[step];
		}
		const parent = node?.parentNode;
		if (
			node !== undefined &&
			isCommentNode(node) &&
			parent !== undefined &&
			parent !== null &&
			isElementNode(parent) &&
			parent.childNodes.length === 1
		) {
			node.replaceWith(content.ownerDocument.createTextNode(""));
		}
	}
	tpl.stamp = stamp;
	return stamp;
}

/** One step per node on the way to a slot, however many slots are past it. */
function planWalk(content: DocumentFragment, slots: readonly Slot[]): Walk {
	const only = content.childNodes.length === 1 ? content.firstChild : null;
	const root = only !== null && isElementNode(only) ? only : undefined;
	const steps: number[] = [];
	const reached = new Map<string, number>([["", 0]]);
	const reach = (path: NodePath): number => {
		const key = path.join(".");
		const known = reached.get(key);
		if (known !== undefined) return known;
		const last = path[path.length - 1] ?? 0;
		const parent = path.slice(0, -1);
		steps.push(last === 0 ? reach(parent) : ~reach([...parent, last - 1]));
		const node = steps.length;
		reached.set(key, node);
		return node;
	};
	const targets = slots.map(({ path }) =>
		reach(root === undefined ? path : path.slice(1)),
	);
	return { root, steps, targets };
}

/**
 * Compile (and cache) the template for the given strings array. Exposed
 * for the renderer + the SSR path; apps stick to `html`.
 */
export function getTemplate(strings: TemplateStringsArray): Template {
	let cached = TEMPLATE_CACHE.get(strings);
	if (!cached) {
		cached = compile(strings);
		TEMPLATE_CACHE.set(strings, cached);
	}
	return cached;
}

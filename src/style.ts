/**
 * `style=${{ … }}`: a style object, whose values each touch one phase.
 *
 *     html`<header style=${{ opacity: fade, height: () => (open() ? 120 : 64) }}>…</header>`
 *
 * Showing a change takes up to three phases: composition (which elements
 * exist), layout (their size and place) and drawing (how they look). The
 * property a value is bound to says where its change starts, and what comes
 * before never runs again: a **draw** property (`opacity`, a colour) is
 * redrawn alone, a **layout** property (`height`, a padding) lays out again
 * without rebuilding anything.
 *
 * | phase  | properties |
 * |--------|------------|
 * | draw   | `opacity`, `translateX`, `translateY`, `scale`, `visible`, `backgroundColor`, `borderColor`, `borderRadius` |
 * | layout | `width`, `height`, their `min…` / `max…`, `top`, `right`, `bottom`, `left`, `padding` and `margin` (and each side), `gap` |
 *
 * A value is constant, or a signal or a function, followed on its own: the
 * others are not read again when it changes. The first five also take a motion
 * value, which the host animates off the JS thread, as `motion=${…}` does.
 *
 * This module is host-free: it reads the object and spells it in CSS. The DOM
 * renderer binds it (`styleDom.ts`), the server writes it as text (`ssr.ts`),
 * and orbit binds it to native views.
 */

import { E_AURORA_INVALID_STYLE } from "./errors.js";
import {
	MOTION_KEYS,
	type MotionKey,
	MotionModel,
	MotionNode,
	motionDriver,
} from "./motion.js";
import { isTemplateResult } from "./types.js";

/** Where a change starts: what is drawn, or the layout (then what is drawn). */
export type StylePhase = "draw" | "layout";

/** The phase each property of a style object touches. */
export const STYLE_PHASES = {
	opacity: "draw",
	translateX: "draw",
	translateY: "draw",
	scale: "draw",
	visible: "draw",
	backgroundColor: "draw",
	borderColor: "draw",
	borderRadius: "draw",
	width: "layout",
	height: "layout",
	minWidth: "layout",
	minHeight: "layout",
	maxWidth: "layout",
	maxHeight: "layout",
	top: "layout",
	right: "layout",
	bottom: "layout",
	left: "layout",
	padding: "layout",
	paddingTop: "layout",
	paddingRight: "layout",
	paddingBottom: "layout",
	paddingLeft: "layout",
	margin: "layout",
	marginTop: "layout",
	marginRight: "layout",
	marginBottom: "layout",
	marginLeft: "layout",
	gap: "layout",
} as const satisfies Record<string, StylePhase>;

export type StyleKey = keyof typeof STYLE_PHASES;

/** A constant, or a signal or a function followed; null leaves the property to the classes. */
type Live<T> = T | null | undefined | (() => T | null | undefined);

/** A length in px (dp on a phone), or a share of the parent. */
type Length = number | `${number}%`;
type AutoLength = Length | "auto";

/** What `style=${…}` takes as an object. */
export interface StyleBinding {
	opacity?: Live<number> | MotionNode;
	/** In px (dp on a phone). */
	translateX?: Live<number> | MotionNode;
	translateY?: Live<number> | MotionNode;
	scale?: Live<number> | MotionNode;
	/** Hidden when false, or 0.5 or less: still laid out, not drawn nor touchable. */
	visible?: Live<boolean | number> | MotionNode;
	/** A colour both hosts read: `#rrggbb`, `rgb()`, `transparent`. A browser takes any. */
	backgroundColor?: Live<string>;
	borderColor?: Live<string>;
	borderRadius?: Live<number>;
	width?: Live<AutoLength>;
	height?: Live<AutoLength>;
	minWidth?: Live<AutoLength>;
	minHeight?: Live<AutoLength>;
	maxWidth?: Live<Length>;
	maxHeight?: Live<Length>;
	top?: Live<AutoLength>;
	right?: Live<AutoLength>;
	bottom?: Live<AutoLength>;
	left?: Live<AutoLength>;
	/** All four sides: not beside a side of its own (`paddingTop`). */
	padding?: Live<Length>;
	paddingTop?: Live<Length>;
	paddingRight?: Live<Length>;
	paddingBottom?: Live<Length>;
	paddingLeft?: Live<Length>;
	/** All four sides: not beside a side of its own (`marginTop`). */
	margin?: Live<AutoLength>;
	marginTop?: Live<AutoLength>;
	marginRight?: Live<AutoLength>;
	marginBottom?: Live<AutoLength>;
	marginLeft?: Live<AutoLength>;
	gap?: Live<Length>;
}

/** A property of a style object, and its value as it was given. */
export type StyleEntry = readonly [key: StyleKey, source: unknown];

const SIDES = ["Top", "Right", "Bottom", "Left"] as const;

/** Lengths that have no `auto` in CSS. */
const NO_AUTO: ReadonlySet<StyleKey> = new Set<StyleKey>([
	"maxWidth",
	"maxHeight",
	"gap",
	"padding",
	"paddingTop",
	"paddingRight",
	"paddingBottom",
	"paddingLeft",
]);

const PERCENTAGE = /^-?\d+(?:\.\d+)?%$/;
/**
 * What a colour is written with. The server writes it into markup, where a
 * `;` or a comment would write other declarations: a browser given the same
 * value refuses it whole.
 */
const COLOR = /^[\w#%.,\s()/+-]+$/;

function isStyleKey(key: string): key is StyleKey {
	return Object.hasOwn(STYLE_PHASES, key);
}

/** Whether `key` is one a motion value may drive. */
export function isMotionKey(key: StyleKey): key is MotionKey {
	return MOTION_KEYS.some((known) => known === key);
}

/** Whether a `style=${…}` value is a style object, not the text of the attribute. */
export function isStyleObject(value: unknown): value is object {
	if (typeof value !== "object" || value === null || isTemplateResult(value)) {
		return false;
	}
	const proto: unknown = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

/**
 * The properties of a style object, in the order it gives them, without those
 * left undefined. Refuses what no host would show: an unknown property, a
 * motion value where nothing animates, a shorthand beside one of its sides
 * (the last written would win, and either may be written last).
 */
export function readStyleObject(value: object): StyleEntry[] {
	const entries: StyleEntry[] = [];
	for (const [key, source] of Object.entries(value)) {
		if (!isStyleKey(key)) {
			throw new E_AURORA_INVALID_STYLE([
				`style.${key} is not supported (${Object.keys(STYLE_PHASES).join(", ")}); a string or a class sets any other`,
			]);
		}
		if (source === undefined) continue;
		if (source instanceof MotionNode && !isMotionKey(key)) {
			throw new E_AURORA_INVALID_STYLE([
				`style.${key} takes no motion value (only ${MOTION_KEYS.join(", ")} do)`,
			]);
		}
		entries.push([key, source]);
	}
	for (const all of ["padding", "margin"] as const) {
		if (!entries.some(([key]) => key === all)) continue;
		const side = SIDES.find((s) =>
			entries.some(([key]) => key === `${all}${s}`),
		);
		if (side !== undefined) {
			throw new E_AURORA_INVALID_STYLE([
				`style.${all} and style.${all}${side} set the same side: give one of them`,
			]);
		}
	}
	return entries;
}

function invalid(key: StyleKey, expected: string, value: unknown): Error {
	return new E_AURORA_INVALID_STYLE([
		`style.${key} must be ${expected}, not ${typeof value === "string" ? JSON.stringify(value) : String(value)}`,
	]);
}

/**
 * A property's value now, checked: a number, a percentage, `auto` or a colour;
 * null leaves the property to the classes. `visible` is 1 or 0 for a boolean.
 */
export function checkStyleValue(
	key: StyleKey,
	value: unknown,
): number | string | null {
	if (value === null || value === undefined) return null;
	if (key === "visible" && typeof value === "boolean") return value ? 1 : 0;
	if (key === "backgroundColor" || key === "borderColor") {
		if (typeof value === "string" && COLOR.test(value)) return value;
		throw invalid(key, "a colour", value);
	}
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (STYLE_PHASES[key] === "draw") throw invalid(key, "a number", value);
	const auto = !NO_AUTO.has(key);
	if (typeof value === "string") {
		if (PERCENTAGE.test(value) || (auto && value === "auto")) return value;
	}
	throw invalid(
		key,
		auto ? 'a number, a percentage or "auto"' : "a number or a percentage",
		value,
	);
}

/** A CSS property, and the entries that make its value: two for `translate`. */
export interface CssProperty {
	readonly name: string;
	readonly entries: readonly StyleEntry[];
}

/** What sets a style object in CSS, one property at a time. */
export function cssProperties(value: object): CssProperty[] {
	const properties = new Map<string, StyleEntry[]>();
	for (const entry of readStyleObject(value)) {
		const name = cssName(entry[0]);
		const entries = properties.get(name);
		if (entries === undefined) properties.set(name, [entry]);
		else entries.push(entry);
	}
	return [...properties].map(([name, entries]) => ({ name, entries }));
}

function cssName(key: StyleKey): string {
	if (key === "translateX" || key === "translateY") return "translate";
	if (key === "visible") return "visibility";
	return key.replace(/[A-Z]/g, (letter) => `-${letter.toLowerCase()}`);
}

/** The text of a CSS property, each source read by `read`; null to not set it. */
export function cssValue(
	{ entries }: CssProperty,
	read: (source: unknown) => unknown,
): string | null {
	const values = new Map<StyleKey, number | string>();
	for (const [key, source] of entries) {
		const value = checkStyleValue(key, read(source));
		if (value !== null) values.set(key, value);
	}
	for (const [key, value] of values) {
		if (key === "translateX" || key === "translateY") {
			return `${values.get("translateX") ?? 0}px ${values.get("translateY") ?? 0}px`;
		}
		if (key === "visible") return Number(value) > 0.5 ? "visible" : "hidden";
		if (key === "opacity" || key === "scale") return String(value);
		return typeof value === "number" ? `${value}px` : value;
	}
	return null;
}

/**
 * A style object as the text of a `style` attribute, for the server: every
 * value as it is now, motion values too. Null when it sets nothing.
 */
export function styleText(
	value: object,
	read: (source: unknown) => unknown,
): string | null {
	const driver = motionDriver();
	const now = (source: unknown): unknown => {
		if (!(source instanceof MotionNode)) return read(source);
		return driver instanceof MotionModel ? driver.read(source.tag) : null;
	};
	const out: string[] = [];
	for (const property of cssProperties(value)) {
		const text = cssValue(property, now);
		if (text !== null) out.push(`${property.name}:${text}`);
	}
	return out.length === 0 ? null : out.join(";");
}

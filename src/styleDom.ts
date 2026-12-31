/**
 * A style object (`style=${{ … }}`) in the DOM renderer: each CSS property is
 * followed on its own, so a value that changes writes the one property it is
 * bound to. Motion values go to the Web Animations API, as `motion=${…}` does.
 */

import type { MotionKey, MotionStyle } from "./motion.js";
import { MotionNode, MotionValue } from "./motion.js";
import { bindMotionDom, hasStyle } from "./motionDom.js";
import { effect, readValue } from "./reactive.js";
import { probe } from "./rerenders.js";
import {
	type CssProperty,
	checkStyleValue,
	cssProperties,
	cssValue,
	isMotionKey,
} from "./style.js";
import type { Disposer } from "./types.js";

/** Bind a style object to `el`. */
export function bindStyleDom(
	el: Element,
	value: object,
	cleanups: Disposer[],
): void {
	const motion: MotionStyle = {};
	for (const property of cssProperties(value)) {
		if (property.entries.some(([, source]) => source instanceof MotionNode)) {
			for (const [key, source] of property.entries) {
				if (!isMotionKey(key)) continue;
				motion[key] =
					source instanceof MotionNode ? source : follow(key, source, cleanups);
			}
		} else if (hasStyle(el)) {
			bindProperty(el, el.style, property, cleanups);
		}
	}
	if (Object.keys(motion).length > 0) bindMotionDom(el, motion, cleanups);
}

function bindProperty(
	el: Element,
	inline: CSSStyleDeclaration,
	property: CssProperty,
	cleanups: Disposer[],
): void {
	const { name, entries } = property;
	let written: string | null | undefined;
	const write = (): void => {
		const next = cssValue(property, readValue);
		if (next === written) return;
		if (next === null) inline.removeProperty(name);
		else inline.setProperty(name, next);
		if (written !== undefined) {
			probe.emit?.({ kind: "attribute", target: el, name: `style.${name}` });
		}
		written = next;
	};
	if (entries.some(([, source]) => typeof source === "function")) {
		cleanups.push(effect(write));
	} else {
		write();
	}
}

/**
 * The half of a `translate` that is no motion value, as one: both halves are a
 * single CSS property, which the other's animation sets whole.
 */
function follow(
	key: MotionKey,
	source: unknown,
	cleanups: Disposer[],
): MotionValue {
	const read = (): number => Number(checkStyleValue(key, readValue(source)));
	const value = new MotionValue(0);
	cleanups.push(
		effect(() => value.set(read())),
		() => value.dispose(),
	);
	return value;
}

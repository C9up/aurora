/// <reference lib="dom" preserve="true" />
/**
 * `@submit.prevent`, `@keydown.enter`: what most listeners start with, written
 * in the event's name.
 *
 * - `self`: only if the event started on this element, not inside it;
 * - a key (`enter`, `escape`, `space`, `up`…) or a held key (`mod`, `shift`…),
 *   on `keydown` and `keyup`. Two keys mean either, two held keys mean both;
 * - `once`: only the first time;
 * - `prevent`, `stop`: `preventDefault()`, `stopPropagation()`.
 *
 * Their order does not matter: what filters comes first, so
 * `@keydown.prevent.enter` leaves every other key alone.
 *
 * On a gesture (`@longpress`, `@pan`, `@swipe`), only `once` means something.
 *
 * An app can name an event of its own with a dot. A name whose ending is not
 * one of these is that name, whole.
 */

import { isDevelopmentPage } from "./developmentPage.js";
import { type GestureName, isGestureName } from "./gestures.js";
import {
	type HeldKey,
	isComposing,
	isHeld,
	isHeldKey,
	isKeyboardEvent,
	KEY_NAMES,
	ownHeldKey,
} from "./keys.js";

/** An event's name, read. */
export interface EventBinding {
	/** The name to listen to. */
	readonly type: string;
	/** What its modifiers ask, or undefined when it has none. */
	readonly modifiers: Modifiers | undefined;
}

interface Modifiers {
	prevent: boolean;
	stop: boolean;
	once: boolean;
	self: boolean;
	/** `KeyboardEvent.key`, in lower case: any of them. */
	readonly keys: string[];
	/** All of them. */
	readonly held: HeldKey[];
}

const read = new Map<string, EventBinding>();

/** What `name`, as written after the `@`, asks. */
export function eventBinding(name: string): EventBinding {
	let binding = read.get(name);
	if (binding === undefined) {
		binding = parse(name);
		read.set(name, binding);
	}
	return binding;
}

function parse(name: string): EventBinding {
	if (!name.includes(".")) return { type: name, modifiers: undefined };
	const parts = name.split(".");
	const keyboard = parts[0] === "keydown" || parts[0] === "keyup";
	const modifiers: Modifiers = {
		prevent: false,
		stop: false,
		once: false,
		self: false,
		keys: [],
		held: [],
	};
	let end = parts.length;
	// From the end: `app.saved.once` is the event `app.saved`, heard once.
	while (end > 1 && apply(parts[end - 1] ?? "", modifiers, keyboard)) end--;
	const type = parts.slice(0, end).join(".");
	if (end > 1) warnUnknown(name, parts[0] ?? "", parts[end - 1] ?? "");
	// `.prevent` alone: there is no event to listen to but that one.
	if (type === "") return { type: name, modifiers: undefined };
	if (isGestureName(type)) warnGesture(name, type, modifiers);
	return { type, modifiers: end === parts.length ? undefined : modifiers };
}

/** Note `part` in `modifiers`; false if it is not one. */
function apply(part: string, modifiers: Modifiers, keyboard: boolean): boolean {
	switch (part) {
		case "prevent":
		case "stop":
		case "once":
		case "self":
			modifiers[part] = true;
			return true;
	}
	if (!keyboard) return false;
	if (isHeldKey(part)) {
		modifiers.held.push(part);
		return true;
	}
	const key = KEY_NAMES.get(part);
	if (key === undefined) return false;
	modifiers.keys.push(key);
	return true;
}

/** `@keydown.entr` listens to an event nobody sends: say so while developing. */
function warnUnknown(name: string, first: string, part: string): void {
	if (!isDevelopmentPage() || typeof document === "undefined") return;
	if (!(`on${first}` in document.documentElement)) return;
	console.warn(
		`[aurora] @${name}: "${part}" is not a modifier, so this listens to an event named "${name}"`,
	);
}

/** A gesture is recognized from several events, and is none itself. */
function warnGesture(
	name: string,
	gesture: GestureName,
	{ prevent, stop, self }: Modifiers,
): void {
	if (!isDevelopmentPage() || !(prevent || stop || self)) return;
	console.warn(
		`[aurora] @${name}: a gesture is not a DOM event, so only ".once" applies to it — write @${gesture}, or listen to the pointer events`,
	);
}

/**
 * What to ask of each event before its listener runs: it applies `modifiers`
 * and answers whether the listener is for this one. One for each element,
 * since `once` is counted there.
 */
export function gate(modifiers: Modifiers): (event: Event) => boolean {
	let spent = false;
	return (event) => {
		if (spent) return false;
		if (modifiers.self && event.target !== event.currentTarget) return false;
		if (!isForKeys(event, modifiers)) return false;
		if (modifiers.once) spent = true;
		if (modifiers.prevent) event.preventDefault();
		if (modifiers.stop) event.stopPropagation();
		return true;
	};
}

function isForKeys(event: Event, { keys, held }: Modifiers): boolean {
	if (keys.length === 0 && held.length === 0) return true;
	if (!isKeyboardEvent(event)) return false;
	if (isComposing(event)) return false;
	if (keys.length > 0 && !keys.includes(event.key.toLowerCase())) return false;
	return held.every((name) => isHeld(event, ownHeldKey(name)));
}

/// <reference lib="dom" preserve="true" />
/**
 * `hotkey("mod+k", open)`: a shortcut for the whole page, that stops with the
 * component that gives it.
 */

import { isDevelopmentPage } from "./developmentPage.js";
import {
	type HeldKey,
	isApple,
	isComposing,
	isHeld,
	isHeldKey,
	isKeyboardEvent,
	KEY_NAMES,
	ownHeldKey,
} from "./keys.js";
import { on } from "./on.js";
import type { Disposer } from "./types.js";

export interface HotkeyOptions {
	/**
	 * Fire while the person types in a field too. By default only a shortcut
	 * with Ctrl, Cmd or Alt does: `/` in a field is a character.
	 */
	typing?: boolean;
	/** Fire while an input method composes a character too. Default `false`. */
	composing?: boolean;
	/** Fire again while the keys are held down. Default `false`. */
	repeat?: boolean;
	/** Keep the browser from acting on the keys as well. Default `true`. */
	prevent?: boolean;
}

/** One combination, read. */
interface Combination {
	/** `KeyboardEvent.key`, in lower case. */
	readonly key: string;
	readonly held: ReadonlySet<Exclude<HeldKey, "mod">>;
	readonly sign: boolean;
}

/**
 * Call `fn` when `keys` are pressed, anywhere in the page: keys joined with
 * `+`, several combinations in a list.
 *
 *   hotkey("mod+k", open)            // Cmd+K on a Mac, Ctrl+K elsewhere
 *   hotkey(["/", "mod+f"], search)
 *
 * Held keys: `mod`, `ctrl`, `meta`, `alt`, `shift`. Keys: a letter, a digit, a
 * sign, `f1`–`f12`, `enter`, `escape`, `space`, `tab`, `backspace`, `delete`,
 * `up`, `down`, `left`, `right`, `home`, `end`, `pageup`, `pagedown`, `plus`.
 *
 * Exactly these: `mod+k` is not `mod+shift+k`. A sign is written as itself,
 * `mod+?` and not `mod+shift+/`: the key that types it is not the same on every
 * keyboard.
 */
export function hotkey(
	keys: string | readonly string[],
	fn: (event: KeyboardEvent) => unknown,
	options: HotkeyOptions = {},
): Disposer {
	const combinations: Combination[] = [];
	for (const written of typeof keys === "string" ? [keys] : keys) {
		const combination = parse(written);
		if (combination !== undefined) combinations.push(combination);
		if (!isDevelopmentPage()) continue;
		if (combination === undefined) {
			console.warn(
				`[aurora] hotkey("${written}"): not a key aurora knows, so it never fires`,
			);
		} else if (combination.sign && combination.held.has("shift")) {
			console.warn(
				`[aurora] hotkey("${written}"): what Shift types with this key depends on the keyboard — write the sign itself, such as "mod+?"`,
			);
		}
	}
	return on("document", "keydown", (event) => {
		if (!isKeyboardEvent(event)) return;
		if (isComposing(event) && options.composing !== true) return;
		const pressed = combinations.find((c) => matches(event, c));
		if (pressed === undefined) return;
		if (options.typing !== true && isText(pressed) && isTyping(event)) return;
		if (options.prevent !== false) event.preventDefault();
		// After: held down, Ctrl+S must not open what the browser has for it.
		if (event.repeat && options.repeat !== true) return;
		fn(event);
	});
}

function parse(written: string): Combination | undefined {
	const parts = written.toLowerCase().split("+");
	const name = parts.pop()?.trim() ?? "";
	const held = new Set<Exclude<HeldKey, "mod">>();
	for (const part of parts) {
		const heldKey = part.trim();
		if (!isHeldKey(heldKey)) return undefined;
		held.add(ownHeldKey(heldKey));
	}
	const key =
		KEY_NAMES.get(name) ??
		(name === "plus" ? "+" : undefined) ??
		([...name].length === 1 || /^f([1-9]|1[0-2])$/.test(name)
			? name
			: undefined);
	if (key === undefined) return undefined;
	const sign = key.length === 1 && key !== " " && !/[\p{L}\d]/u.test(key);
	return { key, held, sign };
}

const HELD = ["ctrl", "meta", "alt", "shift"] as const;

function matches(event: KeyboardEvent, combination: Combination): boolean {
	const { key, held, sign } = combination;
	const typed = event.key.toLowerCase() === key;
	// The keys held to type the character itself are not part of the shortcut:
	// `?` takes Shift on one keyboard and not on another, a French `6` takes it,
	// `@` often takes AltGr, which Windows reads as Ctrl+Alt, or Option on a Mac.
	const alone = held.size === 0;
	const anyShift = sign ? !held.has("shift") : alone && /^\d$/.test(key);
	const anyAlt = sign && alone && typed && typesWithAlt(event);
	for (const name of HELD) {
		if (name === "shift" && anyShift) continue;
		if (anyAlt && (name === "alt" || name === "ctrl")) continue;
		if (isHeld(event, name) !== held.has(name)) return false;
	}
	// Alone, a digit is the character it types: the French `-` is on the `6`.
	return typed || (!(alone && /^\d$/.test(key)) && isPlace(event, key));
}

function typesWithAlt(event: KeyboardEvent): boolean {
	return (
		event.getModifierState("AltGraph") ||
		(isApple() && event.altKey && !event.ctrlKey)
	);
}

/**
 * Is `key` the one pressed, by where it is? For when what it types says
 * nothing: Ctrl+K on a Russian keyboard types `л`, Alt+K on a Mac `˚`, and the
 * `1` of a French one `&`.
 */
function isPlace(event: KeyboardEvent, key: string): boolean {
	// AltGr reads as Ctrl+Alt, and types a character of its own.
	if (event.getModifierState("AltGraph")) return false;
	if (/^\d$/.test(key)) return event.code === `Digit${key}`;
	if (!/^[a-z]$/.test(key)) return false;
	const latin = /^[ -~]$/.test(event.key);
	return !latin && event.code === `Key${key.toUpperCase()}`;
}

/** Would these keys type something, or act, in a field? */
function isText({ held }: Combination): boolean {
	return !held.has("ctrl") && !held.has("meta") && !held.has("alt");
}

/** The kinds of `<input>` nobody types in. */
const NOT_TYPED = new Set([
	"button",
	"checkbox",
	"color",
	"file",
	"image",
	"radio",
	"range",
	"reset",
	"submit",
]);

function isTyping(event: KeyboardEvent): boolean {
	// The element itself, where `target` stops at the shadow root around it.
	const target = event.composedPath()[0];
	if (target instanceof HTMLInputElement) return !NOT_TYPED.has(target.type);
	return (
		target instanceof HTMLTextAreaElement ||
		target instanceof HTMLSelectElement ||
		(target instanceof HTMLElement && target.isContentEditable)
	);
}

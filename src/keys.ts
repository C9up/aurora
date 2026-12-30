/// <reference lib="dom" preserve="true" />
/**
 * The names a key is written with, in `@keydown.enter` and in
 * `hotkey("mod+enter")`, and what the browser calls it.
 */

/** Written name → `KeyboardEvent.key`, in lower case. */
export const KEY_NAMES: ReadonlyMap<string, string> = new Map([
	["enter", "enter"],
	["escape", "escape"],
	["esc", "escape"],
	["space", " "],
	["tab", "tab"],
	["backspace", "backspace"],
	["delete", "delete"],
	["up", "arrowup"],
	["down", "arrowdown"],
	["left", "arrowleft"],
	["right", "arrowright"],
	["home", "home"],
	["end", "end"],
	["pageup", "pageup"],
	["pagedown", "pagedown"],
]);

/** The keys held with another. `mod` is Cmd on a Mac and Ctrl elsewhere. */
export type HeldKey = "mod" | "ctrl" | "meta" | "alt" | "shift";

const HELD_KEYS: ReadonlySet<string> = new Set([
	"mod",
	"ctrl",
	"meta",
	"alt",
	"shift",
]);

export function isHeldKey(name: string): name is HeldKey {
	return HELD_KEYS.has(name);
}

let apple: boolean | undefined;

/** Is this a Mac, an iPhone or an iPad, where shortcuts take Cmd? */
export function isApple(): boolean {
	apple ??=
		typeof navigator !== "undefined" &&
		/mac|iphone|ipad|ipod/i.test(navigator.platform || navigator.userAgent);
	return apple;
}

/** `mod`, as this machine's own key. */
export function ownHeldKey(name: HeldKey): Exclude<HeldKey, "mod"> {
	if (name !== "mod") return name;
	return isApple() ? "meta" : "ctrl";
}

/** Is `name` held down as `event` happens? */
export function isHeld(
	event: KeyboardEvent,
	name: Exclude<HeldKey, "mod">,
): boolean {
	switch (name) {
		case "ctrl":
			return event.ctrlKey;
		case "meta":
			return event.metaKey;
		case "alt":
			return event.altKey;
		case "shift":
			return event.shiftKey;
	}
}

/**
 * Is an input method composing a character? The Enter that accepts what it
 * proposes is not one the page should act on. 229 is how Safari says it, for
 * the key that ends the composition.
 */
export function isComposing(event: KeyboardEvent): boolean {
	return event.isComposing || event.keyCode === 229;
}

/** A browser filling a form sends a `keydown` that is a plain Event, with no key. */
export function isKeyboardEvent(event: Event): event is KeyboardEvent {
	return "key" in event;
}

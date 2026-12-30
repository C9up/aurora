/**
 * `ref=${…}` — the element a template made, handed to the component.
 *
 *   const field = ref<HTMLInputElement>()
 *   onMount(() => field()?.focus())
 *   return html`<input ref=${field}>`
 *
 * A template made the element, so nothing has to look it up: no id to mint, no
 * selector that finds another instance's node, or none.
 *
 * Host-free: what `el` is belongs to the renderer that calls `bindRef`.
 */

import { isSignal, type ReadSignal, setOwner, signal } from "./reactive.js";
import type { Disposer } from "./types.js";

/**
 * The element bound with `ref=${…}`, or null: on the server, before it is in
 * the document, and once it left. A signal, so an effect that reads it runs
 * again when the element arrives and when it leaves.
 */
export type Ref<T> = ReadSignal<T | null>;

/** Make a ref to bind to one element. For the rows of a list, bind a function. */
export function ref<T>(): Ref<T> {
	return signal<T | null>(null);
}

/**
 * @internal Bind `value` to `el`: a ref to fill, or a function to call with it.
 * Returns what does it, to run once the element is in the document — before,
 * it can be neither focused nor measured. Running it twice does it once.
 *
 * Nothing to bind is allowed (`ref=${props.ref}`).
 */
export function bindRef(
	el: object,
	value: unknown,
	cleanups: Disposer[],
): (() => void) | undefined {
	if (value === null || value === undefined || value === false) {
		return undefined;
	}
	if (typeof value !== "function") {
		console.warn(
			`[aurora] ref expects a ref() or a function, not ${typeof value} — nothing was bound`,
		);
		return undefined;
	}
	/** What ends with the element: the function's teardown, the effects it made. */
	const owned: Disposer[] = [];
	let waiting = true;
	cleanups.push(() => {
		waiting = false;
		for (const end of owned.splice(0)) end();
	});
	return () => {
		if (!waiting) return;
		waiting = false;
		if (isSignal<object | null>(value)) {
			// Written as an updater: an `<object>` element is callable in some
			// browsers, and a function is read as an updater.
			value(() => el);
			if (value() !== el) {
				console.warn(
					"[aurora] ref was given a memo, which cannot hold an element — bind a ref()",
				);
				return;
			}
			// Not if it was bound to another element since.
			owned.push(() =>
				value((held: object | null) => (held === el ? null : held)),
			);
			return;
		}
		const previous = setOwner(owned);
		try {
			const teardown: unknown = Reflect.apply(value, undefined, [el]);
			if (isTeardown(teardown)) owned.push(teardown);
		} finally {
			setOwner(previous);
		}
	};
}

function isTeardown(value: unknown): value is Disposer {
	return typeof value === "function";
}

/// <reference lib="dom" preserve="true" />
/**
 * `on()`: a listener on something the template did not make — the window, the
 * document, a media query — or on an element held by a `ref`, that stops with
 * what started it.
 *
 *   on("window", "resize", measure)
 *   on(box, "scroll", follow, { passive: true })   // box = ref<HTMLElement>()
 *
 * For an element of the template, `@event=${…}` stays the way.
 */

import { whenMounted } from "./component.js";
import { effect, onDispose, untrack } from "./reactive.js";
import { serverRender } from "./serverRender.js";
import type { Disposer } from "./types.js";

/** The events `T` is known to send, by name. */
export type EventsOf<T> = T extends Window
	? WindowEventMap
	: T extends Document
		? DocumentEventMap
		: T extends HTMLElement
			? HTMLElementEventMap
			: T extends SVGElement
				? SVGElementEventMap
				: T extends MediaQueryList
					? MediaQueryListEventMap
					: Record<never, never>;

/** The event `T` sends under the name `K`; a plain `Event` for a name it does not declare. */
export type EventOf<T, K> = K extends keyof EventsOf<T>
	? EventsOf<T>[K]
	: Event;

/** Any event name, with the ones `T` is known to send proposed first. */
export type EventNameOf<T> = (keyof EventsOf<T> & string) | (string & {});

/** An element that comes and goes: a `ref()`, or any function that reads one. */
export type TargetSource<T extends EventTarget> = () => T | null | undefined;

/**
 * Listen to `type` on `target` until the scope this is called in ends — a
 * component, an effect's run, a list row — or the returned function is called.
 *
 * Given a `ref`, it follows it: it listens once the element is there, moves to
 * the next one, and lets go of the one that left.
 *
 * Does nothing on the server, so no `typeof window` around it. What `listener`
 * reads is never tracked.
 */
export function on<K extends EventNameOf<Window>>(
	target: "window",
	type: K,
	listener: (event: EventOf<Window, K>) => unknown,
	options?: AddEventListenerOptions,
): Disposer;
export function on<K extends EventNameOf<Document>>(
	target: "document",
	type: K,
	listener: (event: EventOf<Document, K>) => unknown,
	options?: AddEventListenerOptions,
): Disposer;
export function on<T extends EventTarget, K extends EventNameOf<T>>(
	target: TargetSource<T>,
	type: K,
	listener: (event: EventOf<T, K>) => unknown,
	options?: AddEventListenerOptions,
): Disposer;
export function on<T extends EventTarget, K extends EventNameOf<T>>(
	target: T | null | undefined,
	type: K,
	listener: (event: EventOf<T, K>) => unknown,
	options?: AddEventListenerOptions,
): Disposer;
export function on(
	target:
		| "window"
		| "document"
		| EventTarget
		| TargetSource<EventTarget>
		| null
		| undefined,
	type: string,
	listener: (event: never) => unknown,
	options?: AddEventListenerOptions,
): Disposer {
	if (serverRender.active) return nothing;
	let stop: Disposer = nothing;
	const handler = (event: Event): void => {
		// Here and not left to the browser: `once` means once, not once for each
		// element a ref goes through.
		if (options?.once === true) stop();
		// An event can be sent from inside an effect (`el.focus()`), which would
		// otherwise subscribe to what the listener reads.
		untrack(() => Reflect.apply(listener, undefined, [event]));
	};
	// From the mount on: a component that is built and not shown hears nothing.
	const listen = (to: EventTarget): Disposer => {
		let ended = false;
		whenMounted(() => {
			if (!ended) to.addEventListener(type, handler, options);
		});
		return () => {
			ended = true;
			to.removeEventListener(type, handler, options);
		};
	};
	if (typeof target === "function") {
		stop = effect(() => {
			const to = target();
			return to ? listen(to) : undefined;
		});
		return stop;
	}
	const to = resolve(target);
	if (!to) return nothing;
	stop = listen(to);
	onDispose(stop);
	return stop;
}

function resolve(
	target: "window" | "document" | EventTarget | null | undefined,
): EventTarget | null | undefined {
	if (target === "window") {
		return typeof window === "undefined" ? null : window;
	}
	if (target === "document") {
		return typeof document === "undefined" ? null : document;
	}
	return target;
}

function nothing(): void {}

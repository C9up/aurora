/**
 * Is a page being turned into a string right now?
 *
 * What a slot's function starts (a timer, a listener) must not start on the
 * server, and "is there a `document`" does not tell: a phone's engine has none
 * either. The string renderer says so instead. A component's setup runs before
 * the string is begun: see `whenMounted`, which covers it.
 *
 * Host-free: the timers of `@c9up/aurora/core` read it.
 */
import type { OwnerScope } from "./reactive.js";

export const serverRender: { active: boolean } = { active: false };

/** @internal Run `fn`, which reads what a page shows, as the server does. */
export function onServer<T>(fn: () => T): T {
	const outer = serverRender.active;
	serverRender.active = true;
	try {
		return fn();
	} finally {
		serverRender.active = outer;
	}
}

/**
 * @internal An owner for what the slots of a page create on the server. It is
 * never mounted, so an effect of a slot starts nothing either when it runs again
 * by itself, once the page is a string.
 */
export function neverMounted(): OwnerScope {
	return { owned: undefined, home: { whenMounted() {} } };
}

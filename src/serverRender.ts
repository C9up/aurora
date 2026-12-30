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
export const serverRender: { active: boolean } = { active: false };

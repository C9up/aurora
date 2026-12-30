/**
 * `interval`, `timeout`, `debounce`: timers that stop with what started them.
 *
 *   const Status = component(() => {
 *     interval(read, 2_000)
 *     const search = debounce((text: string) => find(text), 400)
 *     …
 *   })
 *
 * Started in a component's setup, in an effect or in a list row, they end when
 * it does, with nothing to write for it. Started at the top of a module they
 * belong to nobody and run until stopped.
 *
 * What a component starts begins when it is mounted, so nothing does on the
 * server.
 *
 * Host-free: the timers of the engine, which a phone has too.
 */

import { whenMounted } from "./component.js";
import { currentHome, onDispose, untrack } from "./reactive.js";
import { serverRender } from "./serverRender.js";
import type { Disposer } from "./types.js";

/**
 * Call `fn` every `ms`, until its scope ends or the returned function is
 * called. The first call is after `ms`, not now.
 *
 * An `fn` that returns a promise is not called again while it is pending: a
 * slow server gets one request at a time, not a pile of them.
 */
export function interval(fn: () => unknown, ms: number): Disposer {
	let pending = false;
	const tick = (): void => {
		if (pending) return;
		const result = untrack(fn);
		if (!isThenable(result)) return;
		pending = true;
		// `finally` passes a rejection on, so a failure nobody handled is still
		// reported by the host, and the next call still happens.
		void Promise.resolve(result).finally(() => {
			pending = false;
		});
	};
	return start(
		() => setInterval(tick, ms),
		(timer) => clearInterval(timer),
	);
}

/** Call `fn` once after `ms`, unless its scope ends or the returned function is called first. */
export function timeout(fn: () => unknown, ms: number): Disposer {
	const call = (): void => {
		untrack(fn);
	};
	return start(
		() => setTimeout(call, ms),
		(timer) => clearTimeout(timer),
	);
}

type Timer = ReturnType<typeof setTimeout>;

/** Begin a timer that ends with the scope being built now. */
function start(begin: () => Timer, end: (timer: Timer) => void): Disposer {
	let timer: Timer | undefined;
	let ended = serverRender.active;
	whenMounted(() => {
		// Stopped, or its effect run again, before the component was mounted.
		if (!ended) timer = begin();
	});
	const stop = (): void => {
		ended = true;
		if (timer !== undefined) end(timer);
		timer = undefined;
	};
	onDispose(stop);
	return stop;
}

/** What {@link debounce} returns: `fn`, held back, with the call it is holding. */
export interface Debounced<TArgs extends unknown[]> {
	(...args: TArgs): void;
	/** Forget the call that is waiting, if there is one. */
	cancel(): void;
	/** Make the call that is waiting now, if there is one. */
	flush(): void;
}

/**
 * `fn`, called `ms` after the last call, with that call's arguments. Once the
 * scope it was made in ends, a waiting call is dropped and later ones do
 * nothing. A call made in a component's setup counts from the mount on.
 */
export function debounce<TArgs extends unknown[]>(
	fn: (...args: TArgs) => unknown,
	ms: number,
): Debounced<TArgs> {
	const made = currentHome();
	let timer: Timer | undefined;
	let waiting: TArgs | undefined;
	let ended = false;
	/** Calls and cancellations, counted: of two, the later one stands. */
	let count = 0;
	let standing = 0;

	const clear = (): void => {
		clearTimeout(timer);
		waiting = undefined;
	};
	const cancel = (): void => {
		standing = ++count;
		clear();
	};
	const flush = (): void => {
		const args = waiting;
		// Before the call: `fn` may call itself back.
		clear();
		if (args !== undefined) untrack(() => fn(...args));
	};
	const call = (...args: TArgs): void => {
		if (ended || serverRender.active) return;
		const turn = ++count;
		const wait = (): void => {
			if (ended || turn < standing) return;
			standing = turn;
			clearTimeout(timer);
			waiting = args;
			timer = setTimeout(flush, ms);
		};
		// Shared by components, it belongs to none: the one that calls it counts.
		const home = currentHome() ?? made;
		if (home === undefined) wait();
		else home.whenMounted(wait);
	};
	onDispose(() => {
		ended = true;
		cancel();
	});
	return Object.assign(call, { cancel, flush });
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
	return (
		typeof value === "object" &&
		value !== null &&
		"then" in value &&
		typeof value.then === "function"
	);
}

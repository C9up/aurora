/**
 * `resource()`: data a component shows, that loads by itself.
 *
 *   const logs = resource(
 *     () => props.active() && { app: props.app, text: query() },
 *     ({ app, text }, { signal }) => readLogs(app, text, signal),
 *     { every: 2_000 },
 *   )
 *   // logs.data(), logs.error(), logs.loading(), logs.reload()
 *
 * It loads when the component mounts, again when what its source reads
 * changes, and again at an interval if asked. What is out of date is aborted.
 *
 * `command()` is the other half: something a person launches (save, delete).
 *
 * Host-free: `AbortController` and the timers, which a phone has too.
 */

import { whenMounted } from "./component.js";
import { isDevelopmentPage } from "./developmentPage.js";
import { isPageHidden, onPageVisibility } from "./pageVisibility.js";
import {
	batch,
	effect,
	onDispose,
	type ReadSignal,
	signal,
	untrack,
} from "./reactive.js";
import { sameData } from "./sameData.js";
import { serverRender } from "./serverRender.js";

/** What a loader is given beside its input. */
export interface LoadContext {
	/** Aborted when this load is out of date, or its component gone. */
	readonly signal: AbortSignal;
}

/** What a source answers to load nothing for now. */
export type Paused = null | undefined | false;

export interface ResourceOptions<T> {
	/**
	 * Data already there, from the server's props for instance: it is shown at
	 * once, and the first load is not made.
	 */
	initial?: T;
	/**
	 * Load again this many ms after the last load ended. A function is asked
	 * after each load, with the data; `null` is no refresh this time. Waits
	 * while the page is hidden.
	 */
	every?: number | ((data: T | null) => number | null);
	/**
	 * Is the new data the same as what is shown? Then nothing is told. By
	 * default plain objects, arrays and dates are compared by content.
	 */
	equals?: (a: T, b: T) => boolean;
}

export interface Resource<T> {
	/** The last data loaded, kept while another load runs and if it fails. */
	readonly data: ReadSignal<T>;
	/** What the last load failed with, `null` once one succeeds. */
	readonly error: ReadSignal<unknown>;
	/**
	 * Is a load someone waits for running: the first, one for a new input, or a
	 * `reload()`? A refresh from `every` happens behind the data and is not one.
	 */
	readonly loading: ReadSignal<boolean>;
	/**
	 * Load now. Resolves once a load has ended, well or not: this one, or the one
	 * that replaced it. Does nothing while the source is paused, or once the
	 * component is gone; a load they stop is over too.
	 */
	reload(): Promise<void>;
}

type Loader<S, T> = (
	input: Exclude<S, Paused>,
	context: LoadContext,
) => Promise<T>;

export function resource<T>(
	load: (context: LoadContext) => Promise<T>,
	options: ResourceOptions<T> & { initial: T },
): Resource<T>;
export function resource<T>(
	load: (context: LoadContext) => Promise<T>,
	options?: ResourceOptions<T>,
): Resource<T | null>;
/**
 * `source` reads the signals `load` depends on, and answers its input. `null`,
 * `undefined` or `false` pauses: nothing loads, what was loading is aborted,
 * the data stays.
 */
export function resource<S, T>(
	source: () => S,
	load: Loader<S, T>,
	options: ResourceOptions<T> & { initial: T },
): Resource<T>;
export function resource<S, T>(
	source: () => S,
	load: Loader<S, T>,
	options?: ResourceOptions<T>,
): Resource<T | null>;
export function resource<S, T>(
	first: (() => S) | ((context: LoadContext) => Promise<T>),
	second?: Loader<S, T> | ResourceOptions<T>,
	third?: ResourceOptions<T>,
): Resource<T | null> {
	if (typeof second === "function") {
		// NAMED CAST: the overloads pair a second function with a source.
		return build(first as () => S, second, third ?? {});
	}
	// NAMED CAST: and a lone function with a loader, which has no input.
	const load = first as (context: LoadContext) => Promise<T>;
	return build(
		() => true,
		(_, context) => load(context),
		second ?? {},
	);
}

function isPaused(input: unknown): input is Paused {
	return input === null || input === undefined || input === false;
}

/** The longest a timer can wait. Past it, it would not wait at all. */
const MAX_WAIT = 2 ** 31 - 1;

/**
 * Data too deep to compare, such as a tree whose nodes know their parent, is
 * new data.
 */
function sameContent(a: unknown, b: unknown): boolean {
	try {
		return sameData(a, b);
	} catch {
		return false;
	}
}

function build<S, T>(
	source: () => S,
	load: Loader<S, T>,
	{ initial, every, equals = sameContent }: ResourceOptions<T>,
): Resource<T | null> {
	const data = signal<T | null>(initial ?? null, {
		equals: (a, b) => a === b || (a !== null && b !== null && equals(a, b)),
	});
	const error = signal<unknown>(null);
	const loading = signal(false);

	let input: S | null = null;
	let started = false;
	let ended = false;
	/** The first load is not made when its data was given. */
	let given = initial !== undefined;
	let running: AbortController | undefined;
	let timer: ReturnType<typeof setTimeout> | undefined;
	/** A refresh came due while the page was hidden. */
	let due = false;
	/** Who waits for a `reload()`: told when a load ends, or none will. */
	const waiting: Array<() => void> = [];
	const tell = (): void => {
		for (const resolve of waiting.splice(0)) resolve();
	};

	const halt = (): void => {
		clearTimeout(timer);
		due = false;
		running?.abort();
		running = undefined;
	};

	const refresh = (): void => {
		if (isPageHidden()) due = true;
		else void run(false);
	};

	const plan = (): void => {
		const wait = typeof every === "function" ? every(data()) : every;
		if (wait === undefined || wait === null) return;
		// A timer takes `NaN` and `Infinity` for 0, and would never let go of the
		// server.
		if (Number.isFinite(wait)) {
			timer = setTimeout(refresh, Math.min(wait, MAX_WAIT));
		} else if (isDevelopmentPage()) {
			console.warn(
				`[aurora] resource: \`every\` is ${wait}, not a number of ms, so nothing is refreshed — use null to say so`,
			);
		}
	};

	async function run(waited: boolean): Promise<void> {
		const now = input;
		if (ended || isPaused(now)) return;
		halt();
		const controller = new AbortController();
		running = controller;
		// A refresh that takes over from a load someone waits for does not exist:
		// the timer is only set once a load has ended.
		if (waited) loading(true);
		let settle: () => void;
		try {
			// NAMED CAST: the guard above took the paused answers out, which the
			// compiler cannot carry through a generic.
			const next = await load(now as Exclude<S, Paused>, {
				signal: controller.signal,
			});
			settle = () => {
				// As an updater: data that is a function is data.
				data(() => next);
				error(null);
			};
		} catch (failure) {
			settle = () => error(() => failure);
		}
		// Another load took over, or nothing is wanted any more.
		if (running !== controller) return;
		running = undefined;
		try {
			batch(() => {
				try {
					settle();
				} catch (failure) {
					// The app's `equals`.
					error(() => failure);
				}
				loading(false);
			});
		} finally {
			tell();
			// What reads the data may have paused it, or asked for another load.
			if (!ended && running === undefined && !isPaused(input)) {
				clearTimeout(timer);
				untrack(plan);
			}
		}
	}

	const change = (next: S): void => {
		const same = !isPaused(input) && sameContent(input, next);
		input = next;
		if (isPaused(next)) {
			halt();
			loading(false);
			tell();
		} else if (given) {
			given = false;
			plan();
		} else if (!same) {
			void run(true);
		}
	};

	const stops: Array<() => void> = [];
	const start = (): void => {
		if (ended) return;
		started = true;
		stops.push(
			onPageVisibility(() => {
				if (due && !isPageHidden()) void run(false);
			}),
			effect(() => {
				const next = source();
				untrack(() => change(next));
			}),
		);
	};
	onDispose(() => {
		ended = true;
		halt();
		tell();
		for (const stop of stops) stop();
	});
	if (!serverRender.active) whenMounted(start);

	return {
		data,
		error,
		loading,
		reload: async () => {
			// Not mounted yet: mounting will load, even over data that was given.
			if (!started) given = false;
			if (!started || ended || isPaused(input)) return;
			const over = new Promise<void>((resolve) => waiting.push(resolve));
			void untrack(() => run(true));
			await over;
		},
	};
}

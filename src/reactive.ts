/**
 * Reactive core — signals, memos and effects with auto-tracking.
 *
 * No proxies, no VDOM. A `signal<T>()` is a single read/write function that
 * registers itself in the currently-running observer's dependency set when
 * read, and notifies every dependent observer when written.
 *
 * Effects run their callback once eagerly, capture the signals they read,
 * and re-run whenever any of those signals changes. Effects can return a
 * cleanup function that runs before the next re-execution and at disposal.
 *
 * A write marks what depends on it instead of running it there and then:
 * the effects it reaches directly are dirty, those it reaches through a memo
 * only need a check. The marked effects then run once each, parents before
 * the effects they created, and a memo is brought up to date when it is read.
 * Running each observer from inside the write ran an effect once per path to
 * the signal — once for the signal, again for a memo of it — and the first
 * time against the memo's stale value.
 *
 * An effect or a memo owns what its run creates: the effects, memos and
 * components made while it runs are disposed when it runs again or ends.
 */

import { isDevelopmentPage } from "./developmentPage.js";
import { E_AURORA_INTERNAL, E_AURORA_REACTIVE_CYCLE } from "./errors.js";
import { probe } from "./rerenders.js";
import type { EffectCallback } from "./types.js";

/** Reader-only view of a signal. Returned by `memo()`. */
export interface ReadSignal<T> {
	(): T;
	readonly [SIGNAL_BRAND]: true;
}

/** Read-write signal — call with no args to read, with one arg to write. */
export interface Signal<T> {
	(): T;
	(next: T): void;
	(updater: (prev: T) => T): void;
	readonly [SIGNAL_BRAND]: true;
}

/**
 * Brand symbol so consumers can distinguish a signal from a plain function
 * without instanceof. Exposed only via the `isSignal` guard — never call
 * sites need to import this directly.
 */
export const SIGNAL_BRAND: unique symbol = Symbol.for("aurora:signal");

/** Up to date. */
const CLEAN = 0;
/** A memo it read may have changed: check those before deciding to run. */
const CHECK = 1;
/** Something it read changed: run it. */
const DIRTY = 2;
type Freshness = typeof CLEAN | typeof CHECK | typeof DIRTY;

/**
 * Something a computation can read: a signal or a memo, and who reads it.
 *
 * The readers are a linked list rather than a `Set`: a page has far more
 * signals than readers per signal, and an empty `Set` per signal was most of
 * what creating one cost.
 */
interface Dependency {
	/** The readers, in the order they subscribed. */
	first: Link | undefined;
	last: Link | undefined;
	/**
	 * The link of the innermost computation running now that read this, so a
	 * second read in the same run subscribes nothing. Undefined between runs.
	 */
	current: Link | undefined;
	/** The memo behind it, brought up to date before its value is trusted. */
	readonly memo: Computation | undefined;
}

/** One computation reading one dependency: an entry of both their lists. */
interface Link {
	readonly dep: Dependency;
	readonly reader: Computation;
	/** Its neighbours among the dependency's readers. */
	previous: Link | undefined;
	next: Link | undefined;
	/** The next thing the reader read. */
	nextSource: Link | undefined;
	/** `dep.current` before this link took its place: an outer run's, or none. */
	readonly outer: Link | undefined;
	/** Has its reader unsubscribed since? */
	detached: boolean;
}

function createDependency(memo: Computation | undefined): Dependency {
	return { first: undefined, last: undefined, current: undefined, memo };
}

/** An effect or a memo: something that runs, reads, and runs again. */
interface Computation {
	readonly kind: "effect" | "memo";
	/** What its last run read, in the order it read it. */
	firstSource: Link | undefined;
	lastSource: Link | undefined;
	/** Cleanups registered by its last run, run before the next and at disposal. */
	cleanups: Array<() => void> | undefined;
	/** Disposers of what its last run created, ended before the next run. */
	owned: Array<() => void> | undefined;
	/**
	 * How many computations it was created inside. A flush runs the shallower
	 * first, so a parent that is about to dispose its child runs before it,
	 * and the child never runs against a state its parent is removing.
	 */
	readonly depth: number;
	/** The component whose setup created it, directly or inside another. */
	readonly home: Home | undefined;
	/** What reads a memo subscribes to. Undefined for an effect, which nothing reads. */
	node: Dependency | undefined;
	state: Freshness;
	disposed: boolean;
	/** Whether it ran at least once, so a later run is a re-run. */
	ran: boolean;
	/** Is its body running now? */
	active: boolean;
	/**
	 * Did a run start inside another of its own runs? A memo that writes can
	 * cause it. What the outer one reads next is then looked up in the sources,
	 * since `current` was handed back when the inner one ended.
	 */
	reentered: boolean;
	/** The body: an effect's callback, whose teardown it returns, or a memo's recomputation. */
	readonly execute: EffectCallback;
}

/**
 * What a read subscribes: the computation running now, or nothing at top level
 * and inside `untrack()`. Whoever changes it puts back what it found. Not a
 * stack: reading the top of an empty one, `stack[-1]`, was half of what a
 * signal read outside any computation cost.
 */
let observer: Computation | undefined;

/** The computation running now, tracked or not: it owns what is created. */
let running: Computation | undefined;

let batchDepth = 0;
let flushing = false;
/** Effects marked since the last flush, in the order they were marked. */
let queue: Computation[] = [];

/**
 * Past this many runs in one flush, effects are re-running each other in a
 * loop that will not settle. Generous: a real page settles in a few hundred.
 */
const MAX_RUNS_PER_FLUSH = 100_000;

/**
 * Ambient disposal owner. A non-reactive scope (e.g. a component's setup
 * run) registers an array here so effects/memos created during its
 * execution push their disposer into it and are torn down when the scope
 * ends. A computation's run sets its own; `undefined` at top level — no
 * scope, no auto-disposal.
 */
let currentOwner: Owner | undefined;

/**
 * @internal What owns the effects created while it is the ambient owner: the
 * array their disposers go in, or something that makes one when it first has
 * to. Most rows and most effects create none.
 */
export type Owner = Array<() => void> | OwnerScope;

/** @internal See {@link Owner}. */
export interface OwnerScope {
	owned: Array<() => void> | undefined;
	readonly home?: Home | undefined;
}

/** @internal A component, as what its setup creates knows it. */
export interface Home {
	/** Run `start` once it is mounted: now, if it is. */
	whenMounted(start: () => void): void;
}

/**
 * @internal The component what is created now belongs to: the one whose setup
 * is running, or whose effect is — then or since. Undefined anywhere else, an
 * effect of nobody run again during a setup included.
 */
export function currentHome(): Home | undefined {
	return currentOwner === undefined || Array.isArray(currentOwner)
		? undefined
		: currentOwner.home;
}

/** Have `end` run when the ambient owner ends. Nothing at top level. */
function addOwned(end: () => void): void {
	if (currentOwner === undefined) return;
	if (Array.isArray(currentOwner)) currentOwner.push(end);
	else if (currentOwner.owned === undefined) currentOwner.owned = [end];
	else currentOwner.owned.push(end);
}

/**
 * @internal Swap the ambient owner, returning the previous one so the
 * caller can restore it. `component()` uses this to own the effects and
 * memos a setup function creates, so they dispose at unmount instead of
 * keeping their signal subscriptions alive forever.
 */
export function setOwner(owner: Owner | undefined): Owner | undefined {
	const prev = currentOwner;
	currentOwner = owner;
	return prev;
}

/**
 * @internal Run every one of `ends`, even when one of them throws: what the
 * others hold (a listener, a timer, a subscription) must be let go of too.
 */
export function endAll(ends: Iterable<() => void>): void {
	for (const end of ends) {
		try {
			end();
		} catch (error) {
			console.error("[aurora] a cleanup threw", error);
		}
	}
}

/** Register `dep` as read by the observer running now, if one tracks. */
function track(dep: Dependency): void {
	const obs = observer;
	if (obs === undefined || obs.disposed) return;
	const outer = dep.current;
	if (outer !== undefined && outer.reader === obs) return;
	if (obs.reentered && reads(obs, dep)) return;
	const link: Link = {
		dep,
		reader: obs,
		previous: dep.last,
		next: undefined,
		nextSource: undefined,
		outer,
		detached: false,
	};
	if (dep.last === undefined) dep.first = link;
	else dep.last.next = link;
	dep.last = link;
	if (obs.lastSource === undefined) obs.firstSource = link;
	else obs.lastSource.nextSource = link;
	obs.lastSource = link;
	dep.current = link;
}

/** Is `dep` among what `c` read so far? */
function reads(c: Computation, dep: Dependency): boolean {
	for (let link = c.firstSource; link !== undefined; link = link.nextSource) {
		if (link.dep === dep) return true;
	}
	return false;
}

/** The run that made `link` is over: its dependency goes back to the outer run. */
function release(link: Link): void {
	if (link.dep.current !== link) return;
	// An outer run that unsubscribed meanwhile — disposed, or run again inside
	// itself — has to subscribe anew if it reads this once more.
	let outer = link.outer;
	while (outer?.detached) outer = outer.outer;
	link.dep.current = outer;
}

/** Mark everything that reads `dep`. */
function markReaders(dep: Dependency, state: Freshness): void {
	for (let link = dep.first; link !== undefined; link = link.next) {
		mark(link.reader, state);
	}
}

/**
 * Mark `c` at least `state`. An effect leaving CLEAN joins the queue; a memo
 * leaving CLEAN has its readers checked, since its value may change.
 */
function mark(c: Computation, state: Freshness): void {
	if (c.disposed || c.state >= state) return;
	const wasClean = c.state === CLEAN;
	c.state = state;
	if (!wasClean) return;
	if (c.node === undefined) queue.push(c);
	else markReaders(c.node, CHECK);
}

/** Bring `c` up to date: run it if something it read changed. */
function update(c: Computation): void {
	if (c.disposed) return;
	if (c.state === CHECK) {
		// `nextSource` is read after the refresh: one that disposed `c` emptied
		// its list, and there is nothing left to check.
		for (let link = c.firstSource; link !== undefined; link = link.nextSource) {
			if (link.dep.memo !== undefined) update(link.dep.memo);
			// A memo that changed marked its readers dirty, this one included.
			if (isDirty(c)) break;
		}
	}
	if (isDirty(c)) run(c);
	else c.state = CLEAN;
}

/**
 * Read through a call, because refreshing a source changes `c.state` behind
 * the compiler's back: narrowed to CHECK above, it would call DIRTY impossible.
 */
function isDirty(c: Computation): boolean {
	return c.state === DIRTY;
}

/** Run `c`'s body, tracking what it reads and owning what it creates. */
function run(c: Computation): void {
	disposeOwned(c);
	runCleanups(c);
	detach(c);
	c.state = CLEAN;
	if (c.ran) probe.emit?.({ kind: c.kind });
	c.ran = true;
	const nested = c.active;
	if (nested) c.reentered = true;
	c.active = true;
	const prevObserver = observer;
	observer = c;
	const prevOwner = setOwner(c);
	const prevRunning = running;
	running = c;
	try {
		// Taken off first: called on `c`, it would hand it out as `this`.
		const { execute } = c;
		const teardown = execute();
		if (typeof teardown === "function") addCleanup(c, teardown);
	} finally {
		running = prevRunning;
		setOwner(prevOwner);
		observer = prevObserver;
		for (let link = c.firstSource; link !== undefined; link = link.nextSource) {
			release(link);
		}
		c.active = nested;
		if (!nested) c.reentered = false;
	}
}

/** Run the marked effects until none is left, shallowest first. */
function flush(): void {
	flushing = true;
	let runs = 0;
	let failure: { error: unknown } | undefined;
	try {
		while (queue.length > 0) {
			const round = queue;
			queue = [];
			// Stable: effects of one depth keep the order they were marked in.
			round.sort((a, b) => a.depth - b.depth);
			for (const c of round) {
				if (c.disposed || c.state === CLEAN) continue;
				if (++runs > MAX_RUNS_PER_FLUSH) {
					for (const left of [...round, ...queue]) left.state = CLEAN;
					queue = [];
					throw new E_AURORA_REACTIVE_CYCLE([MAX_RUNS_PER_FLUSH]);
				}
				try {
					update(c);
				} catch (error) {
					// One broken effect must not freeze the rest of the page: the others
					// still run, and the first error is rethrown once they have.
					c.state = CLEAN;
					failure ??= { error };
				}
			}
		}
	} finally {
		flushing = false;
	}
	if (failure !== undefined) throw failure.error;
}

/** Flush now, unless a batch or a flush already in progress will. */
function flushIfIdle(): void {
	if (batchDepth === 0 && !flushing) flush();
}

function createComputation(
	kind: "effect" | "memo",
	execute: EffectCallback,
): Computation {
	const c: Computation = {
		kind,
		firstSource: undefined,
		lastSource: undefined,
		cleanups: undefined,
		owned: undefined,
		depth: running === undefined ? 0 : running.depth + 1,
		home: currentHome(),
		node: undefined,
		state: CLEAN,
		disposed: false,
		ran: false,
		active: false,
		reentered: false,
		execute,
	};
	if (kind === "memo") c.node = createDependency(c);
	return c;
}

function dispose(c: Computation): void {
	if (c.disposed) return;
	c.disposed = true;
	disposeOwned(c);
	runCleanups(c);
	detach(c);
	c.state = CLEAN;
}

/**
 * Create a writable signal seeded with `initial`. Reads register the
 * current observer; writes notify every observer that previously read.
 *
 * Optional `{ equals }` swaps the default `Object.is` check — return
 * `true` to skip notifying observers (the new value is "the same").
 */
export function signal<T>(
	initial: T,
	options?: { equals?: (a: T, b: T) => boolean },
): Signal<T> {
	const equals = options?.equals ?? Object.is;
	let value = initial;
	/** Made at the first read that subscribes: many signals never see one. */
	let node: Dependency | undefined;

	function accessor(...args: [] | [T] | [(prev: T) => T]): T | undefined {
		if (args.length === 0) {
			if (observer !== undefined) {
				node ??= createDependency(undefined);
				track(node);
			}
			return value;
		}
		const arg = args[0];
		const next = isUpdater(arg) ? arg(value) : arg;
		if (equals(value, next)) return;
		value = next;
		if (node !== undefined) markReaders(node, DIRTY);
		flushIfIdle();
	}

	// Written directly, not through Reflect, which made this one line most of
	// what creating a signal cost.
	accessor[SIGNAL_BRAND] = true as const;
	// NAMED CAST: one implementation behind three overloads. TypeScript cannot
	// check an overloaded call signature against a single implementation, and
	// the brand it requires was stamped just above.
	return accessor as Signal<T>;
}

/**
 * Is a write's argument an updater rather than the next value? A function is
 * always read as an updater, which is why a signal holding a function is
 * written through `sig(() => fn)`.
 */
function isUpdater<T>(arg: T | ((prev: T) => T)): arg is (prev: T) => T {
	return typeof arg === "function";
}

/**
 * @internal Observer-count test seam for the untrack-leak invariant: a
 * read inside `untrack()` must NOT add a reader to a signal. Returns -1 for
 * a value that is not a signal.
 *
 * It finds the signal's node by reading it as an observer would, then
 * leaving: a registry of every signal, kept for this alone, cost each of them
 * a `WeakMap` entry.
 */
export function observerCount(sig: object): number {
	if (!isSignal(sig)) return -1;
	const reader = createComputation("effect", () => {
		sig();
	});
	run(reader);
	const node = reader.firstSource?.dep;
	dispose(reader);
	let count = 0;
	for (let link = node?.first; link !== undefined; link = link.next) count++;
	return count;
}

/**
 * @internal A slot value as the renderers read it: a signal or a reactive
 * expression is called, anything else is the value itself.
 */
export function readValue(value: unknown): unknown {
	if (typeof value !== "function") return value;
	const read: unknown = Reflect.apply(value, undefined, []);
	return read;
}

/** Runtime guard — distinguishes a signal accessor from any other callable. */
export function isSignal<T = unknown>(value: unknown): value is Signal<T> {
	return (
		typeof value === "function" && Reflect.get(value, SIGNAL_BRAND) === true
	);
}

/**
 * Run `fn` immediately and every time a signal it reads changes. Returns a
 * dispose function — call it to stop the effect and run any pending
 * cleanup.
 *
 * Inside `fn`, return another function to register cleanup that runs
 * before the next execution AND at disposal. Multiple cleanups can also
 * be registered via `onCleanup()`. Effects and memos created inside `fn`
 * belong to this run: they end when the effect runs again or is disposed.
 *
 * Writes made inside `fn` are applied once it returns, as in a `batch`.
 */
export function effect(fn: EffectCallback): () => void {
	const c = createComputation("effect", fn);
	batchDepth++;
	try {
		run(c);
	} finally {
		batchDepth--;
	}
	const stop = () => dispose(c);
	// Register with the ambient owner (a component's setup scope, or the
	// computation running now) so the effect is torn down when that scope
	// ends. `memo()` registers the same way.
	addOwned(stop);
	flushIfIdle();
	return stop;
}

/**
 * @internal Run `fn` when the scope being built now ends: the component whose
 * setup is running unmounts, or the effect running now runs again or is
 * disposed. Nothing at top level, where nothing ends.
 *
 * `onCleanup` for aurora's own helpers: an app may well call them where nothing
 * ends, for as long as the page lasts, and is not to be warned about it.
 */
export function onDispose(fn: () => void): void {
	addOwned(fn);
}

/**
 * Run `fn` when what is being built now ends: the component whose setup or
 * `onMount` is running unmounts, or the effect or memo running now runs again
 * or is disposed. An error it throws is swallowed, so the other cleanups run.
 *
 * On the server a component ends with the response, and so does this: `fn`
 * runs there too, for what its setup started. Except for a component that is
 * not shown and that no render knows of: built outside any component, after an
 * `await` or before `renderToString` is called. Build it inside a component, or
 * where it is shown.
 *
 * Returns a function that runs `fn` now instead, once. Called where nothing
 * ends — an event handler, after an `await`, outside any component — `fn` only
 * runs through it, and development says so.
 */
export function onCleanup(fn: () => void): () => void {
	let pending: (() => void) | undefined = fn;
	const end = (): void => {
		const due = pending;
		pending = undefined;
		due?.();
	};
	if (currentOwner === undefined) {
		warnNothingEnds();
	} else if (running !== undefined && currentOwner === running) {
		addCleanup(running, end);
	} else {
		addOwned(() => {
			try {
				end();
			} catch {
				/* swallow — as in an effect, and on the server `document` is missing */
			}
		});
	}
	return end;
}

/** The calls to `onCleanup` already warned about, by their line in the stack. */
const warnedCalls = new Set<string>();

/**
 * Only on a page served in development. Never on a server, where a page
 * function that is no component has nothing to end either.
 */
function warnNothingEnds(): void {
	if (!isDevelopmentPage()) return;
	// The lines that name a place: this function, `onCleanup`, then its caller.
	const places = new Error().stack?.split("\n").filter((l) => /:\d/.test(l));
	const caller = places?.[2]?.trim() ?? "";
	if (warnedCalls.has(caller)) return;
	warnedCalls.add(caller);
	console.warn(
		`[aurora] onCleanup was called where nothing ends, so its function will not run by itself: call it in a component's setup, in onMount or in an effect, before any await. ${caller}`,
	);
}

/** Most computations never have one, so the list is made for the first. */
function addCleanup(c: Computation, fn: () => void): void {
	if (c.cleanups === undefined) c.cleanups = [fn];
	else c.cleanups.push(fn);
}

/**
 * Defer notifications until `fn` returns. Multiple writes to the same
 * signal coalesce into a single observer re-run, and writes across
 * signals re-run each affected observer at most once. A memo read inside
 * the batch is already up to date.
 */
export function batch<T>(fn: () => T): T {
	batchDepth++;
	try {
		return fn();
	} finally {
		batchDepth--;
		flushIfIdle();
	}
}

/**
 * Read signals inside `fn` without registering them as dependencies of
 * the current observer. Useful when an effect needs the current value of
 * a signal but should not re-run when it changes.
 */
export function untrack<T>(fn: () => T): T {
	// No observer, rather than a dummy one: a dummy would subscribe to every
	// signal read and never leave.
	const previous = observer;
	observer = undefined;
	try {
		return fn();
	} finally {
		observer = previous;
	}
}

/**
 * Derived read-only signal — `fn` re-runs when a signal it reads changes and
 * the memo is read, and the latest return value is cached and handed out by
 * the returned accessor. A recomputation that returns an equal value
 * (`Object.is`, or `options.equals`) re-runs nothing that reads the memo.
 * Cleanups inside `fn` (via `onCleanup`) run on every recomputation.
 *
 * `equals` is how a memo that builds a new array or object each time stays
 * quiet when the content did not change:
 *
 *     const open = memo(() => rows().filter((r) => r.open), { equals: sameItems })
 */
export function memo<T>(
	fn: () => T,
	options?: { equals?: (a: T, b: T) => boolean },
): ReadSignal<T> {
	const equals = options?.equals ?? Object.is;
	// Filled by the first run, which happens below before anything can read.
	let box: { value: T } | undefined;
	const c = createComputation("memo", () => {
		const next = fn();
		if (box === undefined) {
			box = { value: next };
			return;
		}
		if (equals(box.value, next)) return;
		box.value = next;
		if (c.node !== undefined) markReaders(c.node, DIRTY);
	});
	const { node } = c;
	run(c);
	addOwned(() => dispose(c));
	const read = (): T => {
		if (c.state !== CLEAN) update(c);
		if (node !== undefined) track(node);
		if (box === undefined) {
			throw new E_AURORA_INTERNAL(["memo: the first computation did not run"]);
		}
		return box.value;
	};
	return Object.assign(read, { [SIGNAL_BRAND]: true as const });
}

function runCleanups(c: Computation): void {
	const queued = c.cleanups;
	if (queued === undefined) return;
	c.cleanups = undefined;
	for (const cleanup of queued) {
		try {
			cleanup();
		} catch {
			/* swallow — cleanup errors must not block sibling cleanups */
		}
	}
}

/** End what the computation's last run created. */
function disposeOwned(c: Computation): void {
	const { owned } = c;
	if (owned === undefined) return;
	c.owned = undefined;
	endAll(owned);
}

/** Unsubscribe `c` from everything its last run read. */
function detach(c: Computation): void {
	let link = c.firstSource;
	c.firstSource = undefined;
	c.lastSource = undefined;
	while (link !== undefined) {
		const { dep, previous, next, nextSource } = link;
		if (previous === undefined) dep.first = next;
		else previous.next = next;
		if (next === undefined) dep.last = previous;
		else next.previous = previous;
		link.detached = true;
		release(link);
		link.nextSource = undefined;
		link = nextSource;
	}
}

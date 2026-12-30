/**
 * Component runtime.
 *
 *   const Counter = component<{ initial?: number }>(({ initial = 0 }) => {
 *     const count = signal(initial)
 *     onMount(() => { document.title = `Count: ${count()}` })
 *     return html`<button @click="${() => count(count() + 1)}">${count}</button>`
 *   })
 *
 * Setup runs **once** when the component is created (mount time).
 * `onMount` / `onUnmount` are bound to the per-component context active
 * during setup, so they see the right cleanup queue when the component
 * is unmounted later. State lives in plain `signal()` / `memo()` from
 * `./reactive.js` — there's no separate hook layer, and signals work
 * both inside and outside a component setup.
 *
 * Unlike React, there is no re-render — reactivity is push-based via the
 * signals the setup function captures. The compiled template is what
 * actually moves on screen.
 */

import { readEach } from "./each.js";
import {
	E_AURORA_MISSING_CONTEXT,
	E_AURORA_OUTSIDE_COMPONENT,
} from "./errors.js";
import {
	currentHome,
	endAll,
	type Home,
	isSignal,
	type OwnerScope,
	setOwner,
	untrack,
} from "./reactive.js";
import { probe } from "./rerenders.js";
import {
	type Disposer,
	type EffectCallback,
	TEMPLATE_RESULT_BRAND,
	type TemplateResult,
} from "./types.js";

/**
 * Active component context. `onMount` / `onUnmount` push into it so a
 * surrounding `render()` can dispose everything when the component
 * unmounts. The stack lets `component()` nest safely.
 */
class ComponentContext implements OwnerScope, Home {
	/** Cleanup functions to run at unmount. `onUnmount` pushes here. */
	cleanups: Disposer[] | undefined;
	/**
	 * The disposers of the effects and memos setup created. Kept apart from
	 * `cleanups` because the server runs these and nothing else: it ends what a
	 * render subscribed, but it never mounted anything to unmount.
	 */
	owned: Disposer[] | undefined;
	/** Mount hooks queued via `onMount` — flushed after setup returns. */
	mountHooks: Array<EffectCallback> | undefined;
	/** Values this component provided, by context key. Most provide none. */
	provided: Map<symbol, unknown> | undefined;
	/**
	 * The components its setup built, when they or what they built have something
	 * to end. The server ends them with this one: one of them may never be shown.
	 */
	built: ComponentContext[] | undefined;
	/** Where it stands: its mount hooks are taken once its setup returned. */
	stage: "setup" | "built" | "mounted" = "setup";
	/** What was asked to start between the two last stages. */
	private late: Array<() => void> | undefined;

	/**
	 * @param above The nearest component above this one that provided
	 *   something, when it was created. `inject` walks these links, and `html`
	 *   keeps one of them for its accessors — one reference, not a copy of the
	 *   stack.
	 */
	constructor(readonly above: ComponentContext | undefined) {}

	get home(): Home {
		return this;
	}

	whenMounted(start: () => void): void {
		if (this.stage === "mounted") {
			start();
		} else if (this.stage === "setup") {
			this.mountHooks ??= [];
			this.mountHooks.push(start);
		} else {
			this.late ??= [];
			this.late.push(start);
		}
	}

	/** Its first mount hook. */
	mounted(): void {
		this.stage = "mounted";
		// For the server only, and it mounts nothing: not to be held here.
		this.built = undefined;
		const late = this.late ?? [];
		this.late = undefined;
		for (const start of late) start();
	}

	/** Add what ends it and every component it built to `into`. */
	collect(into: Set<Disposer>): void {
		for (const end of this.owned ?? []) into.add(end);
		for (const inner of this.built ?? []) inner.collect(into);
	}
}

/**
 * Where the components built outside any other go, while a page is built or
 * turned into a string on the server.
 */
let collector: Set<Disposer> | undefined;

/**
 * @internal Run `fn`, adding what ends the components it builds to `into`,
 * shown or not. Up to its first `await`, if it has one.
 */
export function collectBuilt<T>(into: Set<Disposer>, fn: () => T): T {
	const saved = collector;
	collector = into;
	try {
		return fn();
	} finally {
		collector = saved;
	}
}

/** `ctx` was just built: whoever built it ends it on the server. */
function handToBuilder(ctx: ComponentContext): void {
	if (ctx.owned === undefined && ctx.built === undefined) return;
	const builder =
		contextStack.length > stackBase
			? contextStack[contextStack.length - 1]
			: undefined;
	if (builder === undefined) {
		if (collector !== undefined) ctx.collect(collector);
		return;
	}
	builder.built ??= [];
	builder.built.push(ctx);
}

const contextStack: ComponentContext[] = [];

/**
 * The providers an accessor was written under, while the renderer calls it.
 *
 * A reactive slot is called LATER than the setup it was written in — when the
 * renderer mounts it, and again each time what it reads changes — and by then
 * that setup has returned and its frame is off the stack. `html` records the
 * nearest provider it was called under (see {@link rememberContext}), and the
 * renderer puts it back here around each call, so a part built inside the
 * accessor still reaches it:
 *
 *     SelectContent({ children: () => html`${() => roles().map((r) => SelectItem(…))}` })
 *
 * Only `inject` reads it. `provide`, `onMount` and `onUnmount` still need a
 * component of their own: an accessor is not one, and letting it register
 * hooks on the provider would pile a new set onto it at every re-run.
 */
let ambient: ComponentContext | undefined;

/**
 * How much of the stack belongs to whoever is rendering, under the accessor
 * running now: frames below it are invisible to the accessor, which was
 * written somewhere else.
 */
let stackBase = 0;

/** The nearest component in reach that provided something. */
function nearestProvider(): ComponentContext | undefined {
	const top =
		contextStack.length > stackBase
			? contextStack[contextStack.length - 1]
			: undefined;
	if (top === undefined) return ambient;
	return top.provided !== undefined ? top : top.above;
}

/**
 * Where a template keeps the provider its accessors were written under: a
 * property on the result itself, which the renderer reads once per template
 * — measurably cheaper there than a WeakMap lookup.
 */
const TEMPLATE_PROVIDER: unique symbol = Symbol("aurora:template-provider");

/** The provider `result`'s accessors were written under, if any. */
function templateProvider(
	result: TemplateResult,
): ComponentContext | undefined {
	const carrier: Carrier = result;
	const provider = carrier[TEMPLATE_PROVIDER];
	return provider instanceof ComponentContext ? provider : undefined;
}

/**
 * Record the nearest provider, when the template
 * holds a function the renderer will call later. Nothing is kept under no
 * provider, nor for a template with no function in it.
 */
function rememberContext(
	result: TemplateResult,
	values: readonly unknown[],
): void {
	const provider = nearestProvider();
	if (provider === undefined) return;
	for (const value of values) {
		if (typeof value === "function") {
			const carrier: Carrier = result;
			carrier[TEMPLATE_PROVIDER] = provider;
			return;
		}
	}
}

/** @internal Whether `result`'s accessors were written under a provider. */
export function hasTemplateContext(result: TemplateResult): boolean {
	return templateProvider(result) !== undefined;
}

/** @internal Run `fn` with the providers `result` was written under in reach. */
export function runInTemplateContext<T>(
	result: TemplateResult,
	fn: () => T,
): T {
	const provider = templateProvider(result);
	if (provider === undefined) return fn();
	return runUnder(provider, fn);
}

/**
 * @internal A runner that puts back the providers in reach NOW, for work done
 * later — how `each` builds a row added long after the list was written.
 */
export function captureContext(): <T>(fn: () => T) => T {
	const provider = nearestProvider();
	if (provider === undefined) return (fn) => fn();
	return (fn) => runUnder(provider, fn);
}

/** Run `fn` with `provider` as the nearest one in reach. */
function runUnder<T>(provider: ComponentContext, fn: () => T): T {
	const saved = ambient;
	const savedBase = stackBase;
	ambient = provider;
	stackBase = contextStack.length;
	try {
		return fn();
	} finally {
		ambient = saved;
		stackBase = savedBase;
	}
}

/**
 * @internal A slot value bound to the template it came from: a plain function
 * comes back wrapped so every call — the first and each re-run — happens in
 * that template's context, with the arguments it was called with (a handler
 * keeps its event). Anything else comes back as it was.
 */
export function bindTemplateContext(
	result: TemplateResult,
	value: unknown,
): unknown {
	if (typeof value !== "function" || isSignal(value)) return value;
	if (templateProvider(result) === undefined) return value;
	// A keyed list captured its context when it was written, and the renderer
	// knows it by its brand — wrapping it would hide that.
	if (readEach(value) !== undefined) return value;
	return (...args: unknown[]): unknown =>
		runInTemplateContext(result, () => Reflect.apply(value, undefined, args));
}

function activeContext(): ComponentContext {
	const ctx =
		contextStack.length > stackBase
			? contextStack[contextStack.length - 1]
			: undefined;
	if (!ctx) {
		throw new E_AURORA_OUTSIDE_COMPONENT();
	}
	return ctx;
}

/**
 * Build a component factory. The returned function takes props and
 * produces a `TemplateResult` that can be rendered or nested inside
 * another template.
 *
 * `component()` does NOT itself mount anything — it composes. The
 * outermost `render(Component(props), container)` is what mounts.
 */
export function component<P = Record<string, never>>(
	setup: (props: P) => TemplateResult,
): (props?: P) => TemplateResult {
	return (props?: P) => {
		probe.emit?.({ kind: "setup", name: setup.name });
		const ctx = new ComponentContext(nearestProvider());
		contextStack.push(ctx);
		// Own the reactive scope of setup: effects/memos created here register
		// their disposer into it and tear down at unmount (or, on the
		// server, once the string is built), instead of leaking their signal
		// subscriptions. Restored after setup so the outer scope (or none)
		// resumes. Save/restore handles nested component() calls.
		const prevOwner = setOwner(ctx);
		let result: TemplateResult;
		try {
			// Untracked: a component is built inside the accessor of the slot that
			// shows it, and a signal its setup read became a dependency of that
			// slot — the component updating its own state rebuilt everything the
			// slot held, often the page. Setup runs once; what it shows follows
			// its signals through the template's own bindings.
			// NAMED CAST: a component called without props gets an empty object,
			// which is what its props type says when it declares none
			// (`Record<string, never>`) and all a caller could omit them for.
			result = untrack(() => setup((props ?? ({} as P)) as P));
		} catch (error) {
			// Nothing will ever mount it, so nothing else would end what it began.
			const begun = new Set<Disposer>();
			ctx.collect(begun);
			endAll(begun);
			throw error;
		} finally {
			setOwner(prevOwner);
			contextStack.pop();
		}
		ctx.stage = "built";
		handToBuilder(ctx);
		return wrapWithLifecycle(result, ctx);
	};
}

/**
 * A value a component hands to its descendants without threading it through
 * every prop in between.
 *
 * Compound components need this: a `Select` owns the open state, the active
 * item and the ids, and its trigger, its content and each of its items all
 * read them. Passing that down explicitly means every level in between carries
 * props it does not use, and the composition stops looking like what it builds.
 *
 * ONE RULE, and it is the whole of the contract: a descendant sees the value
 * only if it is CREATED INSIDE the provider's setup. Aurora evaluates
 * eagerly — there is no JSX compiler deferring anything — so
 *
 *     Parent({ children: [Child()] })       // Child() ran BEFORE Parent's setup
 *
 * hands `Child` nothing, while
 *
 *     Parent({ children: () => [Child()] }) // Parent's setup calls it
 *
 * works, because the thunk runs while the provider is on the stack. A
 * component that provides anything therefore reads its children itself,
 * inside setup.
 */
export interface Context<T> {
	/** Identity. A symbol so two contexts never collide by name. */
	readonly key: symbol;
	/** Shown when nothing provided a value, and named in the error when there is none. */
	readonly name: string;
	readonly hasDefault: boolean;
	readonly defaultValue: T | undefined;
}

/**
 * Declare a context.
 *
 * With no default, `inject` throws when nothing provided one — which is what a
 * compound component wants: `SelectItem` outside a `Select` is a mistake, not
 * a case to handle.
 */
export function createContext<T>(name: string): Context<T>;
export function createContext<T>(name: string, defaultValue: T): Context<T>;
export function createContext<T>(name: string, ...rest: [T] | []): Context<T> {
	return {
		key: Symbol(name),
		name,
		hasDefault: rest.length > 0,
		defaultValue: rest[0],
	};
}

/**
 * Hand a value to everything created inside this component's setup.
 *
 * Returns the value, so the provider can keep using it in one statement.
 */
export function provide<T>(context: Context<T>, value: T): T {
	const ctx = activeContext();
	ctx.provided ??= new Map();
	ctx.provided.set(context.key, value);
	return value;
}

/**
 * Read the nearest provided value.
 *
 * Nearest wins: a `Select` inside a `DropdownMenu` shadows the menu's context
 * for its own subtree, which is what a reader of the markup would expect.
 */
export function inject<T>(context: Context<T>): T {
	for (
		let frame = nearestProvider();
		frame !== undefined;
		frame = frame.above
	) {
		if (frame.provided?.has(context.key)) {
			// NAMED CAST: `provide` stored it under this context's key, typed `T`
			// there; the map erases what each key holds.
			return frame.provided.get(context.key) as T;
		}
	}
	// NAMED CAST: `hasDefault` is what says `defaultValue` was given as a `T`.
	if (context.hasDefault) return context.defaultValue as T;
	// Naming both halves, because the fix is almost always one of two things:
	// the component is used outside its parent, or its parent read its
	// children outside setup and the thunk rule was missed.
	throw new E_AURORA_MISSING_CONTEXT([context.name]);
}

/**
 * Stitch the component context onto the returned TemplateResult so the
 * outer renderer can flush mount hooks + register unmount cleanups
 * automatically when this slot is mounted / removed.
 *
 * The mechanism is a `Symbol`-keyed handoff: the renderer's text-slot
 * path (which handles nested TemplateResults) checks for this property
 * and forwards the lifecycle.
 */
const COMPONENT_LIFECYCLE: unique symbol = Symbol.for("aurora:component");

/** What a component hands its renderer: hooks to run once mounted, teardowns for unmount. */
export interface ComponentLifecycle {
	mountHooks: ReadonlyArray<EffectCallback>;
	/** Everything to run at unmount: the disposers below, then `onUnmount`. */
	cleanups: readonly Disposer[];
	/** Only the disposers of what setup created — what the server ends. */
	disposers: readonly Disposer[];
	/** The components it is made of, when they built others: the server ends those too. */
	builders?: ReadonlyArray<ComponentContext> | undefined;
}

/**
 * What a component that registered nothing hands its renderer. Shared, since
 * most are like that; still attached, since a renderer tells a component from
 * a plain template by it.
 */
const EMPTY_LIFECYCLE: ComponentLifecycle = {
	mountHooks: [],
	cleanups: [],
	disposers: [],
};

/**
 * A template and what rides on it: the lifecycle of the component that made it
 * and the provider of its accessors, under symbols rather than being part of
 * what a template is. A template made by hand has neither.
 */
interface Carrier extends TemplateResult {
	[COMPONENT_LIFECYCLE]?: unknown;
	[TEMPLATE_PROVIDER]?: unknown;
}

/**
 * @internal A template with room for both. An object that gains a property
 * after it was made changes shape, which cost more than building it.
 */
export function createTemplate(
	strings: TemplateStringsArray,
	values: readonly unknown[],
): TemplateResult {
	const result: Carrier = {
		strings,
		values,
		[TEMPLATE_RESULT_BRAND]: true,
		[COMPONENT_LIFECYCLE]: undefined,
		[TEMPLATE_PROVIDER]: undefined,
	};
	rememberContext(result, values);
	return result;
}

function wrapWithLifecycle(
	result: TemplateResult,
	ctx: ComponentContext,
): TemplateResult {
	// MERGE, never overwrite. A component is free to return another one's
	// result rather than a template of its own —
	//
	//     const TextField = component((props) => Field({ ... }))
	//     const Passthrough = component((props) => props.children)
	//
	// and both hand back an object that ALREADY carries a lifecycle. Assigning
	// over it dropped the inner component's hooks on the floor: its setup ran,
	// its bindings worked, and its `onMount` never fired — so a component whose
	// whole job happens on mount did nothing at all, silently. A floating
	// surface reached through such a wrapper never opened.
	//
	// This one's hooks go FIRST: it is the outer component, and the renderer
	// drains the queue outermost-first everywhere else.
	const existing = readComponentLifecycle(result);
	if (
		ctx.owned === undefined &&
		ctx.built === undefined &&
		ctx.cleanups === undefined &&
		ctx.mountHooks === undefined
	) {
		if (existing === undefined) {
			const carrier: Carrier = result;
			carrier[COMPONENT_LIFECYCLE] = EMPTY_LIFECYCLE;
		}
		return result;
	}
	const mountHooks = ctx.mountHooks ?? [];
	// What it owns may ask later on whether it is mounted.
	if (ctx.owned !== undefined || ctx.built !== undefined) {
		mountHooks.unshift(() => ctx.mounted());
	}
	const owned = ctx.owned ?? [];
	const cleanups = [...owned, ...(ctx.cleanups ?? [])];
	const builders = ctx.built === undefined ? undefined : [ctx];
	const lifecycle: ComponentLifecycle =
		existing === undefined
			? { mountHooks, cleanups, disposers: owned, builders }
			: {
					mountHooks: [...mountHooks, ...existing.mountHooks],
					cleanups: [...cleanups, ...existing.cleanups],
					disposers: [...owned, ...existing.disposers],
					builders: [...(builders ?? []), ...(existing.builders ?? [])],
				};
	const carrier: Carrier = result;
	carrier[COMPONENT_LIFECYCLE] = lifecycle;
	return result;
}

/**
 * Internal — extract the lifecycle attachment a `component()` left on a
 * TemplateResult, if any. The renderer calls this after mounting the
 * fragment so onMount fires once the DOM is live, and the returned
 * cleanups bubble into the outer dispose chain.
 */
export function readComponentLifecycle(
	result: TemplateResult,
): ComponentLifecycle | undefined {
	const carrier: Carrier = result;
	const carried = carrier[COMPONENT_LIFECYCLE];
	// Its own are known; one from another copy of aurora is checked.
	if (carried === undefined) return undefined;
	if (carried === EMPTY_LIFECYCLE) return EMPTY_LIFECYCLE;
	return isComponentLifecycle(carried) ? carried : undefined;
}

function isComponentLifecycle(value: unknown): value is ComponentLifecycle {
	return (
		typeof value === "object" &&
		value !== null &&
		"mountHooks" in value &&
		Array.isArray(value.mountHooks) &&
		"cleanups" in value &&
		Array.isArray(value.cleanups) &&
		"disposers" in value &&
		Array.isArray(value.disposers)
	);
}

// ─── Lifecycle ────────────────────────────────────────────────────

/**
 * Schedule a callback to run after the component is mounted into the
 * live document. Returning a function from `onMount` registers it as an
 * unmount cleanup.
 */
export function onMount(fn: EffectCallback): void {
	const ctx = activeContext();
	ctx.mountHooks ??= [];
	ctx.mountHooks.push(fn);
}

/**
 * @internal Run `start` once the component it is called for is mounted (see
 * `currentHome`), and now when there is none. What it starts never starts on the server, which
 * mounts nothing: not even for a render that fails, or never comes, and so
 * would never have ended it.
 */
export function whenMounted(start: () => void): void {
	const home = currentHome();
	if (home === undefined) start();
	else home.whenMounted(start);
}

/**
 * Schedule a callback to run when the component unmounts. Equivalent
 * to the cleanup return of `onMount` but available without a paired
 * mount action.
 */
export function onUnmount(fn: () => void): void {
	const ctx = activeContext();
	ctx.cleanups ??= [];
	ctx.cleanups.push(fn);
}

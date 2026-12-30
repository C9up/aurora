/**
 * Live components — server-resident reactive UI CORE. The state lives on the
 * server as ordinary aurora signals; this module turns a fine-grained signal
 * change into a PRECISE per-slot patch (`{slot, value}`) instead of re-rendering
 * the whole component. That precision — each signal already knows which template
 * slot it feeds — is the angle that beats HTML-diffing live-view libraries.
 *
 * This is the transport-agnostic core: mount a session, render its initial HTML,
 * dispatch events that mutate signals, and drain / subscribe to the patches
 * produced. The transport stack (broadcast / client / registry / router /
 * server) builds ON this and re-exports through the `./live.js` barrel — kept in
 * a separate module so those transport files import the core WITHOUT forming an
 * import cycle back through the barrel.
 *
 * Node-free / isomorphic: uses only `signal`/`effect` and the string renderer.
 */

import { collectBuilt } from "./component.js";
import { withIdScope } from "./id.js";
import { effect, endAll, isSignal, setOwner } from "./reactive.js";
import { neverMounted, onServer } from "./serverRender.js";
import { renderRetaining } from "./ssr.js";
import { prepareTemplate } from "./templateScanner.js";
import type { TemplateResult } from "./types.js";

/** A precise per-slot update: slot index (positional in the template) + value. */
export interface SlotPatch {
	slot: number;
	value: string;
}

/** A live component: its reactive view + named event handlers that mutate it. */
export interface LiveComponentDefinition {
	/** The reactive view. Slots reading signals become live-patchable. */
	view: TemplateResult;
	/**
	 * Event handlers, by name. A client interaction (`@click="increment"`)
	 * dispatches one of these; it mutates the component's signals, which the
	 * patch tracker turns into a `{slot, value}` patch.
	 */
	handlers?: Record<string, (payload?: unknown) => void>;
}

/** A mounted live component instance — one per connected client session. */
export interface LiveSession {
	/** Initial server-side render (the first full-HTML response). */
	renderToString(): string;
	/**
	 * Run a named handler (mutates signals); emits a patch for the batch.
	 * Returns false, running nothing, when `event` is not one of the
	 * definition's own handler functions.
	 */
	dispatch(event: string, payload?: unknown): boolean;
	/** Collect + clear the patches accumulated since the last drain (pull model). */
	drainPatches(): SlotPatch[];
	/**
	 * Subscribe to patches as they are produced (push model — what the relay
	 * transport hooks into). Use `onPatch` OR `drainPatches`, not both.
	 */
	onPatch(listener: (patch: SlotPatch[]) => void): () => void;
	/** Stop every effect — call on client disconnect to free the session. */
	dispose(): void;
}

/**
 * Mount a live session from a definition factory. Call once per connected
 * client: the factory's signals become that session's private state. To SHARE
 * state across sessions, close the factory over a signal created OUTSIDE it —
 * every session then reads the same signal and patches on its change.
 */
export function mountLiveSession(
	factory: () => LiveComponentDefinition,
	idScope = "",
): LiveSession {
	/** What ends the components of the view, gathered as they are built. */
	const owned = new Set<() => void>();
	// The session owns its id namespace, so every pass that can mint one — the
	// factory here, and any render below — is inside it. The client rebuilds the
	// same view under the same namespace, keyed off the session id it was handed
	// in the mount response.
	const { view, handlers = {} } = withIdScope(idScope, () =>
		collectBuilt(owned, factory),
	);
	const listeners = new Set<(patch: SlotPatch[]) => void>();
	// slot → latest value. `pending` = current (un-flushed) batch; `buffer` =
	// accumulated for pull consumers. Both keyed by slot so repeated writes in
	// one batch collapse to the last value.
	const pending = new Map<number, string>();
	const buffer = new Map<number, string>();
	/** slot → the value the client holds: what was rendered, then each flushed patch. */
	const delivered = new Map<number, string>();
	let priming = true;
	let flushScheduled = false;

	const flush = (): void => {
		flushScheduled = false;
		if (pending.size === 0) return;
		const patch: SlotPatch[] = [];
		for (const [slot, value] of pending) {
			patch.push({ slot, value });
			buffer.set(slot, value);
			delivered.set(slot, value);
		}
		pending.clear();
		for (const listener of listeners) listener(patch);
	};

	const scheduleFlush = (): void => {
		if (flushScheduled) return;
		flushScheduled = true;
		queueMicrotask(flush);
	};

	// One fine-grained effect per reactive slot. The priming run only
	// subscribes; later runs (a signal changed) record the slot's new value.
	const watch = (value: unknown, slot: number): (() => void) => {
		if (!isSignal(value) && typeof value !== "function") return () => {};
		// A listener is a function too, and the view is the template the client
		// hydrates, so it carries them. Calling one here ran a click handler at
		// mount, before anyone clicked — and one that reads and writes the same
		// signal subscribed this effect inside its own write and recursed until
		// the stack gave out. The string renderer drops these slots; so does this.
		// A `ref` waits for an element, and there is none here.
		const directive = prepareTemplate(view.strings).directives[slot]?.name;
		if (directive === "ref" || directive?.startsWith("@")) return () => {};
		return effect(() => {
			const read: unknown = onServer(() => Reflect.apply(value, undefined, []));
			const next = String(read);
			if (priming) {
				delivered.set(slot, next);
				return;
			}
			// An effect re-runs when anything it read changed, and a slot that
			// stringifies to what the client already has sent the same patch
			// again — over the wire, to every session.
			if (delivered.get(slot) === next) {
				pending.delete(slot);
				return;
			}
			pending.set(slot, next);
			scheduleFlush();
		});
	};
	const stops: Array<() => void> = [];
	const outer = setOwner(neverMounted());
	try {
		view.values.forEach((value, slot) => {
			stops.push(watch(value, slot));
		});
	} finally {
		setOwner(outer);
	}
	priming = false;

	return {
		// Scoped as well as the factory: a reactive slot holding a component
		// (`${() => Card()}`) is invoked at render time, not at construction, so
		// its ids are minted here.
		// Retaining: the components in the view keep feeding this session's
		// patches after the string is built, so they end with the session.
		renderToString: () =>
			withIdScope(idScope, () => renderRetaining(view, owned)),
		dispatch(event, payload) {
			// Own functions only. The name comes from the client, and looked up
			// through the prototype chain it reached `constructor`, `toString` and
			// `__defineGetter__` — and every inherited method of a class instance.
			if (!Object.hasOwn(handlers, event)) return false;
			const handler = handlers[event];
			if (typeof handler !== "function") return false;
			handler(payload);
			flush(); // synchronous — one patch per dispatch (batches the handler's writes)
			return true;
		},
		drainPatches() {
			flush();
			const patch: SlotPatch[] = [];
			for (const [slot, value] of buffer) patch.push({ slot, value });
			buffer.clear();
			return patch;
		},
		onPatch(listener) {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		dispose() {
			for (const stop of stops) stop();
			endAll(owned);
			owned.clear();
			listeners.clear();
			pending.clear();
			buffer.clear();
			delivered.clear();
		},
	};
}

/// <reference lib="dom" preserve="true" />
// This file uses browser globals. The reference pulls the DOM lib in for
// THIS file whatever `lib` the consumer configured, so a Node app
// typechecking against our sources does not trip over `window` —
// `types: "./src/index.ts"` means every consumer reads them.
/**
 * Render a `TemplateResult` to the DOM and keep it reactive.
 *
 * `render(template, container)` clones the parsed `<template>`, walks to
 * each slot, attaches the corresponding value (with `effect()` for any
 * reactive expression), and appends the result to the container. The
 * returned dispose function tears down every effect and removes the
 * mounted nodes.
 */

import { getTemplate, stampOf } from "./compile.js";
import { bindTemplateContext, readComponentLifecycle } from "./component.js";
import { type EachList, readEach, readEachItems } from "./each.js";
import { E_AURORA_DUPLICATE_KEY } from "./errors.js";
import { eventBinding, gate } from "./eventModifiers.js";
import { bindGesture, isGestureName, withLocation } from "./gestures.js";
import {
	firstWindow,
	LazyLayout,
	type LazyList,
	type LazyView,
	sameWindow,
} from "./lazy.js";
import { bindMotionDom, bindScrollDom } from "./motionDom.js";
import {
	isChildNode,
	isCommentNode,
	isElementNode,
	isTextNode,
} from "./nodes.js";
import {
	batch,
	effect,
	endAll,
	isSignal,
	memo,
	type OwnerScope,
	readValue,
	type Signal,
	setOwner,
	signal,
	untrack,
} from "./reactive.js";
import { bindRef } from "./ref.js";
import { probe } from "./rerenders.js";
import { isStyleObject } from "./style.js";
import { bindStyleDom } from "./styleDom.js";
import { assertNotMarkup, assertPropertyValue } from "./templateScanner.js";
import {
	type AttrSlot,
	type BooleanAttrSlot,
	type Disposer,
	type EffectCallback,
	type EventSlot,
	isTemplateResult,
	type PropSlot,
	type Slot,
	type TemplateResult,
	type TextSlot,
} from "./types.js";
import { guardUrlAttribute, guardUrlProperty } from "./urlGuard.js";

export type { Disposer };

/**
 * The `onMount` hooks collected while a tree is built, and whether they have
 * already been run.
 *
 * A bare array was not enough. The root flushes it once, after the fragment is
 * in the document; a reactive slot that swapped its content LATER kept
 * appending to that same array, and nothing flushed it again — the component's
 * setup ran, its `onMount` never did, and the hooks piled up for the life of
 * the page. The flag is what lets a later update tell "collect these, the root
 * will run them" from "the root is done, run mine myself".
 */
export interface MountQueue {
	/** Made for the first hook: most of what is built has none. */
	hooks: Array<EffectCallback> | undefined;
	/** What fills the refs bound in it, before any hook runs. */
	refs: Array<() => void> | undefined;
	flushed: boolean;
	/** What it was filled for is gone: its hooks have nothing to mount any more. */
	ended: boolean;
}

/** @internal An empty queue. */
export function mountQueue(flushed = false): MountQueue {
	return { hooks: undefined, refs: undefined, flushed, ended: false };
}

/**
 * @internal The content `queue` was filled for ends with `cleanups`. It can go
 * before its hooks ran: a ref being filled, or the `onMount` of something else,
 * changes what a slot shows.
 */
export function endsWith(queue: MountQueue, cleanups: Disposer[]): void {
	if (queue.hooks === undefined) return;
	cleanups.push(() => {
		queue.ended = true;
	});
}

/** @internal Have `hook` run when `queue` is flushed. */
export function addHook(queue: MountQueue, hook: EffectCallback): void {
	if (queue.hooks === undefined) queue.hooks = [hook];
	else queue.hooks.push(hook);
}

/** Have `attach` run before the hooks of `queue`. */
function addRef(queue: MountQueue, attach: () => void): void {
	if (queue.refs === undefined) queue.refs = [attach];
	else queue.refs.push(attach);
}

/**
 * @internal `inner` will be flushed by a hook of `outer`: have its refs filled
 * with those of `outer`, so an `onMount` finds the elements of every slot in its
 * template. `inner` keeps them too, for when the refs of `outer` are filled
 * already; each fills once.
 */
export function deferRefs(inner: MountQueue, outer: MountQueue): void {
	if (inner.refs === undefined) return;
	for (const attach of inner.refs) addRef(outer, attach);
}

/**
 * @internal Fill the refs waiting in `queue`, now that their elements are in the
 * document. In one update: an effect that reads two of them runs once.
 *
 * As with the hooks, one that fails must not stop the others from mounting.
 */
export function attachRefs(queue: MountQueue): void {
	const { refs } = queue;
	if (refs === undefined) return;
	queue.refs = undefined;
	try {
		untrack(() =>
			batch(() => {
				for (const attach of refs) {
					try {
						attach();
					} catch (error) {
						console.error("[aurora] a ref function threw", error);
					}
				}
			}),
		);
	} catch (error) {
		console.error("[aurora] an effect threw when a ref was filled", error);
	}
}

/**
 * @internal The content `queue` was filled for is in the document: run its
 * hooks. Marked flushed first, so a slot nested in that content that swaps
 * later runs its own.
 */
export function flushHooks(queue: MountQueue, cleanups: Disposer[]): void {
	queue.flushed = true;
	attachRefs(queue);
	const { hooks } = queue;
	if (hooks === undefined) return;
	queue.hooks = undefined;
	runMountHooks(hooks, cleanups, queue);
}

/**
 * Run hooks, sending any teardown to `cleanups`.
 *
 * Failures are swallowed per hook: one component's bad `onMount` must not stop
 * its siblings from mounting.
 *
 * Stops once `queue` has ended. A hook can end it itself, by closing what it is
 * in: what that hook started came after `cleanups` ran, and ends here.
 */
export function runMountHooks(
	hooks: Array<EffectCallback>,
	cleanups: Disposer[],
	queue?: MountQueue,
): void {
	const ended = (): boolean => queue?.ended === true;
	// The hooks' effects end with the component: an effect an `onMount`
	// created had no owner, and went on running after the component that made
	// it was unmounted.
	const previous = setOwner(cleanups);
	try {
		for (const hook of hooks) {
			if (ended()) return;
			try {
				const teardown = hook();
				if (typeof teardown === "function") cleanups.push(teardown);
			} catch {
				/* swallow — one bad onMount should not block sibling components */
			}
			if (ended()) endAll(cleanups.splice(0));
		}
	} finally {
		setOwner(previous);
	}
}

/**
 * Mount a TemplateResult into `container`. Returns a `Disposer` that
 * stops every reactive effect and removes the mounted nodes. Calling it
 * twice is a no-op.
 */
export function render(
	result: TemplateResult,
	container: Element | DocumentFragment,
): Disposer {
	const cleanups: Disposer[] = [];
	const queue = mountQueue();

	// Untracked, hooks included: a root is its own even when an effect renders
	// it. An overlay renders its content into a portal from the effect that
	// follows its open state, and what the content read while it was built, or
	// when it mounted, re-ran that effect.
	//
	// Unowned for the same reason: an effect ends what its run created when it
	// runs again, and an overlay that keeps its content open across re-runs of
	// that effect would find it frozen. Only the disposer below ends a root.
	const mountedNodes = untrack(() => {
		const previousOwner = setOwner(undefined);
		let built: Mounted;
		try {
			built = mount(result, cleanups, queue);
		} finally {
			setOwner(previousOwner);
		}
		const { content, owned } = built;
		container.appendChild(content);

		// `onMount` hooks fire after the fragment is live in the document so
		// callbacks that measure / focus / observe see a real DOM. A returned
		// cleanup function joins the unmount queue.
		attachRefs(queue);
		if (queue.hooks !== undefined) runMountHooks(queue.hooks, cleanups);
		queue.hooks = undefined;
		queue.refs = undefined;
		// From here on the root never flushes again, so a slot that mounts
		// something later has to run its own hooks.
		queue.flushed = true;
		return owned;
	});

	let disposed = false;
	return () => {
		if (disposed) return;
		disposed = true;
		// Untracked too: the effect that rendered a root usually disposes it at
		// the start of its next run, and what an `onUnmount` or an `onMount`'s
		// teardown read there subscribed that effect.
		//
		// In one update: a ref emptied on the way re-ran a slot not disposed
		// yet, which mounted something during the unmount.
		untrack(() =>
			batch(() => {
				endAll(cleanups.splice(0));
				for (const node of mountedNodes.splice(0)) node.remove();
			}),
		);
	};
}

/**
 * Pending multi-slot attribute group — collected during the per-slot
 * pass so the renderer can wire a single effect per `(element, attr)`
 * after every contributing value is known.
 */
interface MultiAttrGroup {
	el: Element;
	name: string;
	staticParts: readonly string[];
	/** Source-ordered values from each contributing slot. */
	values: unknown[];
}

/**
 * A template built, not in the document yet, and the nodes of it that it owns.
 *
 * It owns its template's own top-level nodes — static content and the anchors
 * of its slots — and nothing a slot put in front of an anchor. What a slot
 * shows is the slot's: it removes it when it changes or is disposed. Keeping
 * it here as well held it in memory after the slot had replaced it: a list
 * the root kept for the life of the page held every page a slot had shown.
 */
export interface Mounted {
	/** What to insert: a fragment, or the template's only element. */
	content: DocumentFragment | Element;
	/** The same as nodes, in order: what the slots put at the top level too. */
	nodes: readonly ChildNode[];
	owned: ChildNode[];
}

/**
 * Build a fragment for a TemplateResult and register cleanups.
 *
 * @internal Exported so `hydrate.ts` can client-render a reactive
 * nested-template subtree when the signal changes after hydration
 * (the swap path — see `hydrateTextSlot`).
 */
export function mount(
	result: TemplateResult,
	cleanups: Disposer[],
	queue: MountQueue,
): Mounted {
	const owned: ChildNode[] = [];
	const content = buildTemplate(result, cleanups, queue, owned);
	// A lone element has no slot beside it to add to what it is.
	const nodes = isChildNode(content) ? owned : Array.from(content.childNodes);
	return { content, nodes, owned };
}

/** What {@link mount} does, adding the nodes the template owns to `owned` when asked. */
function buildTemplate(
	result: TemplateResult,
	cleanups: Disposer[],
	queue: MountQueue,
	owned?: ChildNode[],
): DocumentFragment | Element {
	const tpl = getTemplate(result.strings);
	const { steps, targets } = tpl.walk;
	// Imported, not cloned: a clone belongs to the template's inert document,
	// whose timeline never runs, and an animation a `motion=${…}` starts before
	// the element is in the page was lost when the page adopted it.
	const content = tpl.element.ownerDocument.importNode(stampOf(tpl), true);
	// Before any slot puts its content in.
	if (owned !== undefined) {
		if (isChildNode(content)) owned.push(content);
		else owned.push(...content.childNodes);
	}

	// Forward any component()-attached lifecycle from this result.
	const lifecycle = readComponentLifecycle(result);
	if (lifecycle) {
		for (const hook of lifecycle.mountHooks) addHook(queue, hook);
		for (const c of lifecycle.cleanups) cleanups.push(c);
	}

	// Multi-slot attrs need every contributing value before we can join
	// the final string. Collect them in a first pass, attach effects
	// after.
	let multiGroups: Map<string, MultiAttrGroup> | undefined;

	// Reach EVERY slot's node before applying any of them. Applying a text
	// slot inserts nodes into the fragment, which shifts the siblings the
	// remaining steps count on — so a slot sitting after a nested
	// template (`${Icon()}${label}`) used to resolve to the wrong node, or to
	// none, and silently never bound. Fragments exist precisely so a component
	// needs no wrapper element; they must not cost the slots that follow them.
	const reached = new Array<Node | null>(steps.length + 1);
	reached[0] = content;
	let at = 1;
	for (const step of steps) {
		// Fail-soft: a step off the child list leaves the slots past it without a
		// node, which are skipped below, instead of crashing the whole render.
		const from = reached[step < 0 ? ~step : step] ?? null;
		reached[at++] =
			from === null ? null : step < 0 ? from.nextSibling : from.firstChild;
	}

	for (let i = 0; i < tpl.slots.length; i++) {
		const slot = tpl.slots[i];
		if (slot === undefined) continue;
		const node = reached[targets[i] ?? -1];
		if (node === null || node === undefined) {
			// Path didn't resolve — skip this binding rather than crash. Degrades to a dead binding; the surrounding render
			// (and any command driving it) survives.
			if (typeof console !== "undefined") {
				console.warn(
					`[aurora] render: slot ${i} (${slot.kind}) path ${slot.path.join(".")} did not resolve — skipping binding`,
				);
			}
			continue;
		}
		// Type guard: an attr/bool/prop/event slot needs an Element. On a
		// structural desync the path can land on an EXISTING node of the wrong
		// type (Text/Comment) — casting it to Element and calling setAttribute
		// would throw "setAttribute is not a function". Degrade like the null
		// case (skip the binding) instead of crashing the whole render.
		if (slot.kind === "text") {
			// A text slot is anchored on the marker comment the template put there.
			if (!isCommentNode(node) && !isTextNode(node)) {
				if (typeof console !== "undefined") {
					console.warn(
						`[aurora] render: slot ${i} (text) path ${slot.path.join(".")} resolved to a node that is not its marker — skipping binding`,
					);
				}
				continue;
			}
			applyTextSlot(
				slot,
				node,
				bindTemplateContext(result, result.values[i]),
				cleanups,
				queue,
			);
			continue;
		}
		if (!isElementNode(node)) {
			if (typeof console !== "undefined") {
				console.warn(
					`[aurora] render: slot ${i} (${slot.kind}) path ${slot.path.join(".")} resolved to a non-element node — skipping binding`,
				);
			}
			continue;
		}
		if (slot.kind === "attr" && slot.staticParts !== undefined) {
			multiGroups ??= new Map();
			collectMultiAttr(slot, node, result.values[i], multiGroups);
		} else {
			applyElementSlot(slot, node, result.values[i], cleanups, queue);
		}
	}

	if (multiGroups !== undefined) {
		for (const group of multiGroups.values()) {
			applyMultiAttrGroup(group, cleanups);
		}
	}

	return content;
}

function applyElementSlot(
	slot: Exclude<Slot, TextSlot>,
	node: Element,
	value: unknown,
	cleanups: Disposer[],
	queue: MountQueue,
): void {
	switch (slot.kind) {
		case "attr":
			if (bindsRef(slot, node, value, cleanups, queue)) return;
			applyAttrSlot(slot, node, value, cleanups);
			return;
		case "boolean-attr":
			applyBooleanAttrSlot(slot, node, value, cleanups);
			return;
		case "prop":
			applyPropSlot(slot, node, value, cleanups);
			return;
		case "event":
			applyEventSlot(slot, node, value, cleanups);
			return;
	}
}

/**
 * Text slot — replace the marker comment with whatever the value
 * resolves to. The anchor comment stays in place; new content is
 * inserted before it, and each re-render swaps out only the nodes it
 * previously inserted.
 *
 * A slot removes what it shows when it is disposed, as well as when it
 * changes. It keeps only the nodes it owns (see {@link Mounted}): what a slot
 * nested in its content shows belongs to that slot, which is disposed first
 * and removes it — and which may have replaced it since.
 */
function applyTextSlot(
	_slot: TextSlot,
	place: Comment | Text,
	value: unknown,
	cleanups: Disposer[],
	queue: MountQueue,
): void {
	const lone = isTextNode(place) ? place : undefined;
	const list = readEach(value);
	if (list !== undefined) {
		const anchor = anchorAt(place);
		lone?.remove();
		bindEach(list, anchor, cleanups, queue, {
			build: (rowValue, rowCleanups, rowQueue) =>
				renderValueIntoNodes(rowValue, rowCleanups, rowQueue).nodes,
			ownsNodes: true,
		});
		return;
	}
	if (rendersNothing(value)) return;
	if (isScalar(value)) {
		// Text that never changes: none of what follows, which is there to
		// replace it. Most of a list's slots are this.
		const text = lone ?? place.ownerDocument.createTextNode("");
		text.data = String(value);
		if (lone === undefined) place.parentNode?.insertBefore(text, place);
		// Even inside an element of the template: one that something else moved
		// out of its row stays behind when the row goes, and must not show it.
		cleanups.push(() => text.remove());
		return;
	}
	const slot: ShownSlot = {
		place,
		queue,
		shown: NOT_SHOWN,
		text: undefined,
		nodes: undefined,
		cleanups: undefined,
	};
	if (isSignal(value) || typeof value === "function") {
		const dispose = effect(() => {
			// Only the accessor is a dependency of the slot. What showing its
			// value reads — the `onMount` of what it swapped in — belongs to that
			// component, as a list's rows own theirs (see `bindEach`): tracked
			// here, it rebuilt everything the slot held each time it changed.
			const next = readValue(value);
			// A first text runs nothing that could read a signal.
			if (slot.shown === NOT_SHOWN && isScalar(next)) showText(slot, next);
			else untrack(() => show(slot, next));
		});
		// Root disposal tears down the slot's own effect AND whatever
		// subtree is currently mounted.
		cleanups.push(() => {
			dispose();
			empty(slot);
		});
	} else {
		show(slot, value);
		// Static value never re-runs, but its subtree (e.g. a one-shot
		// nested template) still needs to be disposed with the root.
		cleanups.push(() => empty(slot));
	}
}

/** What {@link ShownSlot.shown} holds before the first value: no value is it. */
const NOT_SHOWN = Symbol("not shown");

/** A text slot whose content can be replaced, and what it shows now. */
interface ShownSlot {
	/**
	 * The comment its content goes in front of. A slot alone in its element has
	 * an empty text node there, which its first text fills: it stays so for as
	 * long as the slot shows text, and most never show anything else.
	 */
	place: Comment | Text;
	/** The queue of the tree the slot is in. */
	readonly queue: MountQueue;
	/** The value it shows, to leave it alone when the next one renders the same. */
	shown: unknown;
	/** The text node it shows, when what it shows is one scalar: updated in place. */
	text: Text | undefined;
	/** The other nodes it shows and owns (see {@link Mounted}). */
	nodes: ChildNode[] | undefined;
	/**
	 * Disposers of what it shows. A slot that swaps a nested template for
	 * another must dispose the OLD subtree's effects and event listeners: in
	 * the shared `cleanups` they would live until the whole root goes, a stale
	 * subscription leaked on every branch change.
	 */
	cleanups: Disposer[] | undefined;
}

/** Dispose what `slot` shows and take it out. */
function empty(slot: ShownSlot): void {
	const { cleanups, nodes, text } = slot;
	slot.cleanups = undefined;
	if (cleanups !== undefined) endAll(cleanups.splice(0));
	slot.nodes = undefined;
	slot.text = undefined;
	text?.remove();
	if (nodes !== undefined) for (const n of nodes) n.remove();
}

/** `place` when it is a comment, else one put where its text node is. */
function anchorAt(place: Comment | Text): Comment {
	if (!isTextNode(place)) return place;
	const anchor = place.ownerDocument.createComment("");
	place.after(anchor);
	return anchor;
}

/** Give `slot` the comment that content other than one text goes in front of. */
function anchorOf(slot: ShownSlot): Comment {
	const { place } = slot;
	if (!isTextNode(place)) return place;
	const anchor = anchorAt(place);
	// Not yet its text: only the empty node that held the place.
	if (slot.text === undefined) place.remove();
	slot.place = anchor;
	return anchor;
}

/** Show one text in an empty slot: nothing to dispose, no hook to run. */
function showText(slot: ShownSlot, value: unknown): void {
	slot.shown = value;
	const data = String(value);
	if (isTextNode(slot.place) && data !== "") {
		slot.place.data = data;
		slot.text = slot.place;
		return;
	}
	// An empty text keeps a comment beside it: `normalize()` takes it out.
	const anchor = anchorOf(slot);
	const parent = anchor.parentNode;
	if (parent === null) return;
	slot.text = document.createTextNode(data);
	parent.insertBefore(slot.text, anchor);
}

function show(slot: ShownSlot, value: unknown): void {
	const { queue } = slot;
	if (slot.shown !== NOT_SHOWN) {
		// An effect re-runs when anything it read changed, not only when its
		// result did: a value that renders exactly as the one shown is left
		// alone, its nodes, focus and state included.
		if (sameContent(slot.shown, value)) return;
		probe.emit?.({
			kind: "slot",
			target: slot.place.parentElement ?? undefined,
			hint: Array.isArray(value) ? ARRAY_HINT : undefined,
		});
	}
	slot.shown = value;
	if (isScalar(value)) {
		if (slot.text !== undefined) {
			const data = String(value);
			if (data === "") anchorOf(slot);
			slot.text.data = data;
			return;
		}
		empty(slot);
		showText(slot, value);
		return;
	}
	const anchor = anchorOf(slot);
	empty(slot);
	if (rendersNothing(value)) return;
	// This render's hooks are collected apart from the shared queue,
	// whichever phase we are in, because their TEARDOWNS belong to this
	// slot: the next swap must dispose what it replaces. Left on the root's
	// list, a component mounted per row kept its subscription until the
	// whole page unmounted.
	//
	// Never flushed while it is being built, even long after the root's
	// flush: the content sits in a detached fragment until the insertion
	// below. Inheriting `flushed = true` there made a slot NESTED in the new
	// content run its components' `onMount` at once, before any of it was in
	// the document — `querySelector` found nothing, a measurement read 0.
	// Deferred to this queue instead, they run after the insertion.
	const own = mountQueue();
	const cleanups: Disposer[] = [];
	slot.cleanups = cleanups;
	const { nodes, owned } = renderValueIntoNodes(value, cleanups, own);
	const parent = anchor.parentNode;
	if (!parent) return;
	for (const n of nodes) parent.insertBefore(n, anchor);
	slot.nodes = owned;
	endsWith(own, cleanups);
	if (queue.flushed) {
		// After insertion, exactly as at the root: an `onMount` that
		// measures, focuses or observes has to see a live node.
		flushHooks(own, cleanups);
		return;
	}
	// Still building the initial tree: the nodes are in a detached
	// fragment, so defer to the root's flush. One wrapper carries them, and
	// it returns nothing — the real teardowns go to this render's own, not to
	// the root.
	//
	// It is needed without a hook too, to mark this render's queue flushed. A
	// slot nested in it holds that queue, and when it swaps its content later
	// it has to know the flush already happened — left `false`, its hooks were
	// pushed onto a list nobody would drain again, and a component it built
	// never ran its `onMount`.
	deferRefs(own, queue);
	addHook(queue, () => flushHooks(own, cleanups));
}

/** One row of a keyed list: the accessors it was built with, and its teardowns. */
interface ListRow {
	item: Signal<unknown>;
	index: Signal<number>;
	cleanups: Disposer[];
}

/** A row as hydration adopts it, with the server's nodes it starts from. */
export interface EachRow extends ListRow {
	nodes: ChildNode[];
	/** Whether the row's template is one element, which `nodes` then holds alone. */
	lone: boolean;
}

/**
 * A row in place in its list. It keeps no node list: one would hold on to
 * nodes its content has replaced since.
 *
 * It is also the queue its content's hooks wait in, and the owner of the
 * effects created while it is built: a list makes thousands of rows, and an
 * object for each of the three was much of what a row cost.
 */
interface PlacedRow extends ListRow, MountQueue, OwnerScope {
	/** The row's element when it is only that, else the marker its nodes follow. */
	start: ChildNode;
	/** Whether `start` is the whole row: nothing can come to stand beside it. */
	lone: boolean;
	/** Its place in the list's current order. */
	position: number;
	/** Has it been put in the list's parent? Not while it waits in a fragment. */
	placed: boolean;
	/** The last update that kept it, to tell it from the rows that left. */
	pass: number;
}

/**
 * Which of `rows` can stay where they are while the others move around them:
 * the longest run of rows already in the right order among themselves. Rows
 * never placed are not in it. Undefined when all can stay, which is what most
 * updates find: a row added, removed or changed moves no other.
 *
 * Looks at the rows from `from` to `to`, and answers in that order: 1 for a row
 * that stays, 0 for one to move.
 *
 * Comparing each row with its neighbour instead moved every row between two
 * that were swapped, since each one's neighbour had just moved.
 */
function rowsInOrder(
	rows: readonly PlacedRow[],
	from: number,
	to: number,
): Uint8Array | undefined {
	let last = -1;
	let ordered = true;
	for (let r = from; r < to; r++) {
		const row = rows[r];
		if (row === undefined || !row.placed) continue;
		if (row.position < last) {
			ordered = false;
			break;
		}
		last = row.position;
	}
	if (ordered) return undefined;
	const count = to - from;
	/** `tails[n]`: the row ending the best run of n + 1 rows so far, and its position. */
	const tails = new Int32Array(count);
	const positions = new Int32Array(count);
	/** The row before each in its run, -1 for none. */
	const previous = new Int32Array(count);
	let length = 0;
	for (let i = 0; i < count; i++) {
		const row = rows[from + i];
		if (row === undefined || !row.placed) continue;
		const { position } = row;
		let low = length;
		// Most rows follow the best run so far: nothing to look for.
		if (length > 0 && (positions[length - 1] ?? -1) >= position) {
			low = 0;
			let high = length - 1;
			while (low < high) {
				const middle = (low + high) >> 1;
				if ((positions[middle] ?? -1) < position) low = middle + 1;
				else high = middle;
			}
		}
		previous[i] = low === 0 ? -1 : (tails[low - 1] ?? -1);
		tails[low] = i;
		positions[low] = position;
		if (low === length) length++;
	}
	const kept = new Uint8Array(count);
	for (let i = tails[length - 1] ?? -1; i >= 0; i = previous[i] ?? -1) {
		kept[i] = 1;
	}
	return kept;
}

/**
 * @internal Keep a keyed list's rows in front of `end`, one per key.
 *
 * A row whose key stays keeps its nodes and its effects: it is handed the new
 * element and position through its accessors and moved if the order changed.
 * A new key builds a row; a key that left disposes its row and removes it.
 *
 * A row whose template is one element is that element. Any other starts at an
 * empty comment, and its nodes run to the next row's start or to `end`. The
 * nodes such a row was built with are not enough: what it renders can add nodes
 * at its top level later — a nested list that grows, a slot at its head that
 * swaps — and moving the row has to take them along.
 *
 * An element that something else took out of the list's parent — a panel that
 * moves itself to the body — is left where it went: neither fetched back nor
 * removed with its row.
 *
 * `build` turns a row's rendered value into nodes — the renderer and the
 * hydrator each pass their own. `adopt` is hydration's: on the first run it
 * returns the rows already wired to the server's nodes, in order, instead of
 * building any. `ownsNodes` removes the rows when the list is disposed, as a
 * client-rendered slot removes what it shows; a hydrated tree leaves the
 * server's nodes where they are.
 */
export interface EachBinding {
	build: (
		value: unknown,
		cleanups: Disposer[],
		queue: MountQueue,
	) => readonly ChildNode[];
	/**
	 * Hydration's: the rows the server rendered for `items`, built with
	 * `list` (a lazy list hands its window's), leaving out the nodes in `skip`
	 * (its spacers).
	 */
	adopt?: (
		items: readonly unknown[],
		list: EachList,
		skip: ReadonlySet<Node>,
	) => EachRow[];
	ownsNodes?: boolean;
	/** Told the rows in order, by key with the node each starts at, after each update. */
	placed?: (rows: Array<[unknown, ChildNode]>) => void;
}

export function bindEach(
	list: EachList,
	end: Node,
	cleanups: Disposer[],
	queue: MountQueue,
	options: EachBinding,
): void {
	if (list.lazy !== undefined) {
		bindLazy(list, list.lazy, end, cleanups, queue, options);
		return;
	}
	const { build, ownsNodes, placed } = options;
	// Dropped once used: it holds the server's nodes, which must not outlive
	// the rows that replace them.
	let adopt = options.adopt;
	const doc = end.ownerDocument ?? document;
	const rows = new Map<unknown, PlacedRow>();
	/** The rows as last placed, and their keys. */
	let order: readonly PlacedRow[] = [];
	let orderKeys: readonly unknown[] = [];
	/** Where each row starts: a row's nodes stop where the next one's begin. */
	const starts = new Set<Node>();
	let adopting = adopt !== undefined;
	/** Which update runs: a row it keeps is stamped with it. */
	let pass = 0;

	/** A row's nodes as they stand now, the one it starts at first. */
	function nodesOf(row: PlacedRow): ChildNode[] {
		const out: ChildNode[] = [row.start];
		if (row.lone) return out;
		for (
			let n = row.start.nextSibling;
			n !== null && n !== end && !starts.has(n);
			n = n.nextSibling
		) {
			out.push(n);
		}
		return out;
	}

	/** Whether something else took the row, a lone element, out of the list. */
	function isAway(row: PlacedRow, parent: Node | null): boolean {
		return row.lone && row.placed && row.start.parentNode !== parent;
	}

	function takeOut(row: PlacedRow): void {
		if (!isAway(row, end.parentNode)) {
			for (const n of nodesOf(row)) n.remove();
		}
		starts.delete(row.start);
	}

	/**
	 * Do the rows follow each other up to `end`, in this order? One look at each
	 * node: a row out of place leaves the one expected before it never met.
	 */
	function inPlace(ordered: readonly PlacedRow[], parent: Node): boolean {
		let expected = 0;
		let n: Node | null = ordered[0]?.start ?? end;
		if (n.parentNode !== parent) return false;
		while (n !== null && n !== end) {
			if (n === ordered[expected]?.start) expected++;
			n = n.nextSibling;
		}
		return n === end && expected === ordered.length;
	}

	/** Dispose every row and take them all out, in one go when nothing moved them. */
	function clear(): void {
		const all = order;
		for (const row of all) disposeRow(row);
		const first = all[0];
		const parent = end.parentNode;
		if (first !== undefined && parent !== null && inPlace(all, parent)) {
			const range = doc.createRange();
			range.setStartBefore(first.start);
			range.setEndBefore(end);
			range.deleteContents();
			for (const row of all) starts.delete(row.start);
		} else {
			for (const row of all) takeOut(row);
		}
		rows.clear();
		order = [];
		orderKeys = [];
	}

	/** Put back any row that does not sit right before the one after it. */
	function settle(ordered: readonly PlacedRow[], parent: Node): void {
		let before: Node = end;
		for (let r = ordered.length - 1; r >= 0; r--) {
			const row = ordered[r];
			if (row === undefined) continue;
			let last: Node = row.start;
			for (
				let n = row.lone ? null : last.nextSibling;
				n !== null && n !== end && !starts.has(n);
				n = n.nextSibling
			) {
				last = n;
			}
			if (last.parentNode !== parent || last.nextSibling !== before) {
				for (const n of nodesOf(row)) parent.insertBefore(n, before);
			}
			before = row.start;
		}
	}

	/** The row being built, for `renderRow`: one function serves every row. */
	let building: PlacedRow | undefined;
	/** Where a row starts until it is built. */
	const unbuilt = doc.createComment("");

	function renderRow(): Node | readonly ChildNode[] {
		const row = building;
		if (row === undefined) return [];
		const value = list.render(row.item, row.index);
		return isTemplateResult(value)
			? buildTemplate(value, row.cleanups, row)
			: build(value, row.cleanups, row);
	}

	/**
	 * Build a new row at the end of `waiting`, a fragment that holds it until it
	 * is placed: its nodes then read the same way as a placed row's.
	 *
	 * Its hooks are its own, like a swapped slot's: their teardowns go when the
	 * row goes, not when the page does. Not flushed while it is built, since a
	 * slot nested in it must wait for the row to be placed (see `show`).
	 *
	 * Its effects are its own too: the list builds it inside its own effect,
	 * which ends what its run created when it runs again.
	 */
	function buildRow(
		item: unknown,
		index: number,
		waiting: DocumentFragment,
	): PlacedRow {
		const row: PlacedRow = {
			item: signal(item),
			index: signal(index),
			cleanups: [],
			owned: undefined,
			hooks: undefined,
			refs: undefined,
			flushed: false,
			ended: false,
			start: unbuilt,
			lone: false,
			position: index,
			placed: false,
			pass: 0,
		};
		const previousOwner = setOwner(row);
		const previousRow = building;
		building = row;
		let content: Node | readonly ChildNode[];
		try {
			content = list.run(renderRow);
		} finally {
			building = previousRow;
			setOwner(previousOwner);
		}
		if (content instanceof Element) {
			row.start = content;
			row.lone = true;
		} else {
			row.start = doc.createComment("");
			waiting.appendChild(row.start);
		}
		if (content instanceof Node) waiting.appendChild(content);
		else for (const n of content) waiting.appendChild(n);
		starts.add(row.start);
		return row;
	}

	/** Say where each adopted row starts among the server's nodes. */
	function placeAdopted(adopted: EachRow[]): PlacedRow[] {
		const placed: PlacedRow[] = [];
		const parent = end.parentNode;
		let before: Node = end;
		for (let r = adopted.length - 1; r >= 0; r--) {
			const row = adopted[r];
			if (row === undefined) continue;
			const head = row.nodes[0];
			let start = head;
			if (!row.lone || start === undefined) {
				start = doc.createComment("");
				const next = head ?? before;
				(next.parentNode ?? parent)?.insertBefore(start, next);
			}
			starts.add(start);
			placed.push({
				item: row.item,
				index: row.index,
				cleanups: row.cleanups,
				owned: undefined,
				hooks: undefined,
				refs: undefined,
				flushed: true,
				ended: false,
				start,
				lone: row.lone && head !== undefined,
				position: r,
				placed: true,
				pass: 0,
			});
			before = start;
		}
		return placed.reverse();
	}

	function update(items: readonly unknown[]): void {
		const keys = items.map((item, index) => list.key(item, index));
		const count = keys.length;
		// Most updates touch one place: the rows before it and after it are the
		// same, in the same order, and only those between are looked up.
		const shorter = Math.min(count, order.length);
		let head = 0;
		while (head < shorter && Object.is(keys[head], orderKeys[head])) head++;
		let tail = 0;
		while (
			tail < shorter - head &&
			Object.is(keys[count - 1 - tail], orderKeys[order.length - 1 - tail])
		) {
			tail++;
		}
		const oldEnd = order.length - tail;
		const newEnd = count - tail;
		pass++;
		/** The rows that stay among those between, by place. */
		const found: Array<PlacedRow | undefined> = [];
		/** The keys that have no row yet. */
		let fresh: Set<unknown> | undefined;
		for (let i = head; i < newEnd; i++) {
			const key = keys[i];
			const row =
				i < oldEnd && Object.is(key, orderKeys[i]) ? order[i] : rows.get(key);
			found.push(row);
			let twice: boolean;
			if (row === undefined) {
				fresh ??= new Set();
				twice = fresh.has(key);
				fresh.add(key);
			} else {
				twice =
					row.pass === pass || row.position < head || row.position >= oldEnd;
				row.pass = pass;
			}
			if (twice) {
				const duplicate = keys.find((key, i) => keys.indexOf(key) !== i);
				throw new E_AURORA_DUPLICATE_KEY([String(duplicate)]);
			}
		}
		if (adopting && adopt !== undefined) {
			adopting = false;
			order = placeAdopted(adopt(items, list, new Set()));
			adopt = undefined;
			orderKeys = keys;
			for (const [i, row] of order.entries()) {
				rows.set(keys[i], row);
			}
			placed?.(order.map((row, i) => [keys[i], row.start]));
			return;
		}
		adopting = false;
		probe.emit?.({ kind: "list", target: end.parentElement ?? undefined });

		const ordered: PlacedRow[] = [];
		const built: PlacedRow[] = [];
		/** Where the new rows wait: one fragment for those that follow each other. */
		let waiting: DocumentFragment | undefined;
		for (let i = 0; i < count; i++) {
			const item = items[i];
			const kept =
				i < head
					? order[i]
					: i < newEnd
						? found[i - head]
						: order[i - count + order.length];
			if (kept !== undefined) {
				kept.item(item);
				kept.index(i);
				ordered.push(kept);
				waiting = undefined;
				continue;
			}
			waiting ??= doc.createDocumentFragment();
			const row = buildRow(item, i, waiting);
			ordered.push(row);
			built.push(row);
		}
		if (order.length > 0 && built.length === count) {
			// None stays.
			clear();
		} else {
			for (let i = head; i < oldEnd; i++) {
				const row = order[i];
				if (row === undefined || row.pass === pass) continue;
				disposeRow(row);
				takeOut(row);
				rows.delete(orderKeys[i]);
			}
		}
		for (const row of built) rows.set(keys[row.position], row);
		order = ordered;
		orderKeys = keys;

		const parent = end.parentNode;
		if (parent !== null) arrange(ordered, parent, head, newEnd);
		for (let i = 0; i < count; i++) {
			const row = ordered[i];
			if (row !== undefined) row.position = i;
		}
		if (parent === null) return;
		// Something else may have moved the rows since, a drag and drop library
		// for one: where they were placed is then not where they are.
		if (built.length < count && !inPlace(ordered, parent)) {
			const here = ordered.filter((row) => !isAway(row, parent));
			if (here.length === count || !inPlace(here, parent)) {
				settle(here, parent);
			}
		}
		for (const row of built) row.placed = true;

		placed?.(ordered.map((row, i) => [keys[i], row.start]));

		if (built.length === 0) return;
		const flushRows = (): void => {
			// Every row's refs first: a row's `onMount` may look at another's.
			for (const row of built) attachRefs(row);
			for (const row of built) flushHooks(row, row.cleanups);
		};
		// Still building the initial tree: the root's flush runs them.
		if (queue.flushed) flushRows();
		else {
			for (const row of built) deferRefs(row, queue);
			addHook(queue, flushRows);
		}
	}

	/**
	 * Put the rows from `from` to `to` in order, those around them being so
	 * already. From the end, so each goes right before the one after it: the
	 * rows already in order are left alone, a row that moved is moved once, and
	 * new rows that follow each other go in together.
	 */
	function arrange(
		ordered: readonly PlacedRow[],
		parent: Node,
		from: number,
		to: number,
	): void {
		if (from === to) return;
		let before: Node = ordered[to]?.start ?? end;
		if (before.parentNode !== parent) {
			// What stands after them is not there any more: place them all.
			before = end;
			from = 0;
			to = ordered.length;
		}
		const still = rowsInOrder(ordered, from, to);
		for (let r = to - 1; r >= from; r--) {
			const row = ordered[r];
			if (row === undefined) continue;
			const holder = row.start.parentNode;
			if (!row.placed) {
				// The last of its fragment, which brings those before it along.
				if (holder !== parent && holder instanceof DocumentFragment) {
					parent.insertBefore(holder, before);
				}
				if (row.start.parentNode !== parent) continue;
			} else if (holder !== parent) {
				// Something else took it out: see `isAway`.
				if (row.lone) continue;
				for (const n of nodesOf(row)) parent.insertBefore(n, before);
			} else if (still?.[r - from] === 0) {
				for (const n of nodesOf(row)) parent.insertBefore(n, before);
			}
			before = row.start;
		}
	}

	const dispose = effect(() => {
		const items = readEachItems(list.items);
		// Only the array is a dependency of the list. What a row reads while it
		// is built — a component's setup reading a prop — belongs to the row.
		untrack(() => update(items));
	});
	cleanups.push(() => {
		dispose();
		if (ownsNodes === true) clear();
		else for (const row of order) disposeRow(row);
		rows.clear();
		order = [];
		orderKeys = [];
		starts.clear();
	});
}

const LAZY_ATTRIBUTE = "data-aurora-lazy";

/** A lazy list's spacer: an empty block the rows not built stand behind. */
function makeSpacer(doc: Document, side: "before" | "after"): HTMLElement {
	const spacer = doc.createElement("div");
	spacer.setAttribute(LAZY_ATTRIBUTE, side);
	spacer.setAttribute("aria-hidden", "true");
	sizeSpacer(spacer, 0);
	return spacer;
}

/** Hidden when empty: a gap-separated container would give it a gap. */
function sizeSpacer(spacer: HTMLElement, height: number): void {
	spacer.style.overflowAnchor = "none";
	if (height > 0) {
		spacer.style.display = "";
		spacer.style.height = `${height}px`;
	} else {
		spacer.style.display = "none";
		spacer.style.height = "0px";
	}
}

/** The spacers the server rendered at the head and tail of a lazy list's range. */
function serverSpacers(
	end: Node,
): { before: HTMLElement; after: HTMLElement } | undefined {
	let after: HTMLElement | undefined;
	for (let n = end.previousSibling; n !== null; n = n.previousSibling) {
		if (!(n instanceof HTMLElement)) continue;
		const side = n.getAttribute(LAZY_ATTRIBUTE);
		if (after === undefined) {
			if (side !== "after") return undefined;
			after = n;
		} else if (side === "before") {
			return { before: n, after };
		}
	}
	return undefined;
}

/** The nearest ancestor that scrolls vertically, or null for the page. */
function scrollParent(from: Element): HTMLElement | null {
	for (let el = from.parentElement; el !== null; el = el.parentElement) {
		if (el === el.ownerDocument.body || el === el.ownerDocument.documentElement)
			return null;
		const overflow = getComputedStyle(el).overflowY;
		if (overflow === "auto" || overflow === "scroll" || overflow === "overlay")
			return el;
	}
	return null;
}

/** Run `hook` once the list's nodes are in the document. */
function whenMounted(
	queue: MountQueue,
	cleanups: Disposer[],
	hook: () => Disposer | undefined,
): void {
	if (queue.flushed) {
		runMountHooks([hook], cleanups);
		return;
	}
	addHook(queue, hook);
}

/**
 * @internal A lazy list on the DOM: only the rows intersecting its scroll
 * viewport (plus `overscan`) exist, between two spacers that stand for the
 * others at their measured heights, or the estimate for a row never shown.
 *
 * The rows it builds are an ordinary keyed list over its window, so a row
 * that stays in view keeps its nodes. After each scroll or resize, once per
 * frame, it measures the rows it shows, picks the window again and, when a
 * measure corrected an estimate above the viewport, scrolls by the
 * difference so what was on screen stays put. With `from: "end"` it starts at
 * the bottom and stays there while rows arrive, unless the reader scrolled up.
 *
 * The first window is the one the server rendered (see `firstWindow`), so a
 * hydrated list adopts the server's rows and spacers before it measures.
 */
function bindLazy(
	list: EachList,
	lazy: LazyList,
	end: Node,
	cleanups: Disposer[],
	queue: MountQueue,
	options: EachBinding,
): void {
	const doc = end.ownerDocument ?? document;
	const adopted = options.adopt !== undefined ? serverSpacers(end) : undefined;
	const before = adopted?.before ?? makeSpacer(doc, "before");
	const after = adopted?.after ?? makeSpacer(doc, "after");
	if (adopted === undefined) {
		end.parentNode?.insertBefore(before, end);
		end.parentNode?.insertBefore(after, end);
	}
	if (options.ownsNodes === true) {
		cleanups.push(() => {
			before.remove();
			after.remove();
		});
	}

	const layout = new LazyLayout(lazy);
	const view = signal<LazyView | null>(null);
	const measured = signal(0);
	let placed: Array<[unknown, ChildNode]> = [];

	const { keys, win, start } = ownedBy(cleanups, () => {
		const keys = memo(() => {
			const all = readEachItems(list.items).map((item, index) =>
				list.key(item, index),
			);
			if (new Set(all).size !== all.length) {
				const duplicate = all.find((key, i) => all.indexOf(key) !== i);
				throw new E_AURORA_DUPLICATE_KEY([String(duplicate)]);
			}
			return all;
		});
		const win = memo(
			() => {
				const all = keys();
				measured();
				const current = view();
				layout.keep(all);
				if (current === null) {
					const [first, last] = firstWindow(all.length, lazy);
					return layout.spacers(all, first, last);
				}
				return layout.window(all, current);
			},
			{ equals: sameWindow },
		);
		const start = memo(() => win().start);
		effect(() => {
			const w = win();
			sizeSpacer(before, w.before);
			sizeSpacer(after, w.after);
		});
		return { keys, win, start };
	});

	// The rows: a keyed list over the window, whose rows see their position
	// in the whole list.
	const windowList: EachList = {
		items: () => {
			const w = win();
			return readEachItems(list.items).slice(w.start, w.end);
		},
		key: (item, index) => list.key(item, index + untrack(start)),
		render: (item, index) =>
			list.render(
				item,
				memo(() => index() + start()),
			),
		run: list.run,
	};
	const adopt = options.adopt;
	bindEach(windowList, after, cleanups, queue, {
		build: options.build,
		ownsNodes: options.ownsNodes,
		adopt:
			adopt === undefined
				? undefined
				: (items, rows) => adopt(items, rows, new Set([before, after])),
		placed: (rows) => {
			placed = rows;
		},
	});

	if (
		typeof requestAnimationFrame !== "function" ||
		typeof getComputedStyle !== "function"
	) {
		return;
	}
	whenMounted(queue, cleanups, () => {
		const parent = before.parentElement;
		if (parent === null) return undefined;
		const scroller = scrollParent(before);
		const page = doc.scrollingElement ?? doc.documentElement;
		const box = scroller ?? page;
		let frame = 0;
		let pinned = lazy.from === "end";
		let started = false;

		const viewport = () => {
			if (scroller === null) return { top: 0, height: window.innerHeight };
			const rect = scroller.getBoundingClientRect();
			return {
				top: rect.top + scroller.clientTop,
				height: scroller.clientHeight,
			};
		};
		const atEnd = () =>
			box.scrollTop + (scroller?.clientHeight ?? window.innerHeight) >=
			box.scrollHeight - 2;
		const toEnd = () => {
			box.scrollTop = box.scrollHeight;
		};
		const shown = (el: HTMLElement) => el.style.display !== "none";

		/** Where each shown row starts, in viewport coordinates, and where the last ends. */
		const tops = (): { rows: Array<[unknown, number]>; bottom: number } => {
			const range = doc.createRange();
			const rows: Array<[unknown, number]> = [];
			let bottom = Number.NaN;
			for (const [i, [key, marker]] of placed.entries()) {
				const next = placed[i + 1]?.[1] ?? after;
				if (marker.parentNode === null || next.parentNode !== marker.parentNode)
					continue;
				range.setStartBefore(marker);
				range.setEndBefore(next);
				const rect = range.getBoundingClientRect();
				if (rect.width === 0 && rect.height === 0) continue;
				rows.push([key, rect.top]);
				bottom = rect.bottom;
			}
			if (shown(after)) bottom = after.getBoundingClientRect().top;
			return { rows, bottom };
		};

		const refresh = () => {
			frame = 0;
			const { rows, bottom } = tops();
			// Heights from one row's top to the next: gaps and margins included.
			let changed = false;
			for (const [i, [key, top]] of rows.entries()) {
				const next = rows[i + 1]?.[1] ?? bottom;
				if (Number.isFinite(next) && layout.measure(key, next - top))
					changed = true;
			}
			const port = viewport();
			const anchor = rows.find(
				([, top], i) =>
					(rows[i + 1]?.[1] ?? bottom) > port.top &&
					top <= port.top + port.height,
			);
			const listTop = shown(before)
				? before.getBoundingClientRect().top
				: (rows[0]?.[1] ?? after.getBoundingClientRect().top);
			const was = untrack(win);
			batch(() => {
				if (changed) measured((n) => n + 1);
				view(
					pinned
						? { kind: "end", height: port.height }
						: {
								kind: "span",
								from: port.top - listTop,
								to: port.top - listTop + port.height,
							},
				);
			});
			if (pinned) {
				toEnd();
			} else if (anchor !== undefined) {
				// Keep what was on screen where it was: an estimate corrected
				// above it moved it.
				const now = tops().rows.find(([key]) => Object.is(key, anchor[0]));
				if (now !== undefined && Math.abs(now[1] - anchor[1]) > 0.5)
					box.scrollTop += now[1] - anchor[1];
			}
			if (changed || !sameWindow(was, untrack(win))) schedule();
		};
		const schedule = () => {
			if (frame === 0) frame = requestAnimationFrame(refresh);
		};
		const onScroll = () => {
			if (started && lazy.from === "end") pinned = atEnd();
			schedule();
		};

		const target: EventTarget = scroller ?? window;
		target.addEventListener("scroll", onScroll, { passive: true });
		window.addEventListener("resize", schedule);
		const resized =
			typeof ResizeObserver === "function"
				? new ResizeObserver(schedule)
				: null;
		resized?.observe(parent);
		if (scroller !== null) resized?.observe(scroller);
		// A new array: pick the window again (and follow the end if pinned).
		const stopItems = effect(() => {
			keys();
			untrack(schedule);
		});
		refresh();
		started = true;
		return () => {
			stopItems();
			target.removeEventListener("scroll", onScroll);
			window.removeEventListener("resize", schedule);
			resized?.disconnect();
			if (frame !== 0) cancelAnimationFrame(frame);
		};
	});
}

/**
 * @internal A keyed list an accessor returned, as nodes: its rows and an
 * anchor of its own to keep them in front of, which the list removes with
 * itself.
 */
export function eachNodes(
	list: EachList,
	cleanups: Disposer[],
	queue: MountQueue,
	doc: Document,
	build: (
		value: unknown,
		cleanups: Disposer[],
		queue: MountQueue,
	) => readonly ChildNode[],
): ChildNode[] {
	const holder = doc.createDocumentFragment();
	const end = doc.createComment("");
	holder.append(end);
	bindEach(list, end, cleanups, queue, { build, ownsNodes: true });
	cleanups.push(() => end.remove());
	return Array.from(holder.childNodes);
}

/**
 * @internal Run `fn` with a reactive owner that ends with `cleanups`.
 *
 * A list builds its rows inside its own effect, and an effect ends what its
 * run created when it runs again: a kept row would have lost its effects at
 * the next change of the array. A row is its own owner instead, and goes
 * when the row goes.
 */
export function ownedBy<T>(cleanups: Disposer[], fn: () => T): T {
	const owned: Disposer[] = [];
	cleanups.push(() => endAll(owned.splice(0)));
	const previous = setOwner(owned);
	try {
		return fn();
	} finally {
		setOwner(previous);
	}
}

/** What the row created ends before what it shows. */
function disposeRow(row: PlacedRow): void {
	const { owned } = row;
	row.owned = undefined;
	row.ended = true;
	if (owned !== undefined) endAll(owned);
	endAll(row.cleanups.splice(0));
}

/** A value built into nodes: those to insert, and those the caller owns (see {@link Mounted}). */
interface Rendered {
	nodes: readonly ChildNode[];
	owned: ChildNode[];
}

/** What the re-render counter says when a slot rebuilt an array. */
const ARRAY_HINT =
	"a slot rebuilt a whole array: each(items, key, render) keeps the rows whose key stays";

/** A value a text slot shows as one text node. */
function isScalar(value: unknown): value is string | number | bigint | true {
	return (
		typeof value === "string" ||
		typeof value === "number" ||
		typeof value === "bigint" ||
		value === true
	);
}

function rendersNothing(value: unknown): boolean {
	return value === null || value === undefined || value === false;
}

/**
 * @internal Whether a text slot showing `a` would show exactly the same
 * nodes for `b`: the same scalar text, nothing for both, or templates from
 * the same call site whose values are the same, all the way down.
 *
 * Function values compare by identity — what a new closure would do cannot
 * be known without running it — and a component's template never compares
 * equal: its setup already ran for the new one.
 */
export function sameContent(a: unknown, b: unknown): boolean {
	if (Object.is(a, b)) return true;
	if (rendersNothing(a) && rendersNothing(b)) return true;
	if (isScalar(a) && isScalar(b)) return String(a) === String(b);
	if (Array.isArray(a) && Array.isArray(b)) {
		return (
			a.length === b.length && a.every((item, i) => sameContent(item, b[i]))
		);
	}
	if (isTemplateResult(a) && isTemplateResult(b)) {
		if (a.strings !== b.strings || a.values.length !== b.values.length) {
			return false;
		}
		if (
			readComponentLifecycle(a) !== undefined ||
			readComponentLifecycle(b) !== undefined
		) {
			return false;
		}
		return a.values.every((value, i) => sameSlotValue(value, b.values[i]));
	}
	return false;
}

/**
 * Inside a template, a value may sit in an attribute or a property, where
 * `1` and `"1"` or `null` and `false` are not interchangeable: only nested
 * templates and arrays are compared by what they render.
 */
function sameSlotValue(a: unknown, b: unknown): boolean {
	if (Object.is(a, b)) return true;
	if (
		(isTemplateResult(a) && isTemplateResult(b)) ||
		(Array.isArray(a) && Array.isArray(b))
	) {
		return sameContent(a, b);
	}
	return false;
}

function renderValueIntoNodes(
	value: unknown,
	cleanups: Disposer[],
	queue: MountQueue,
): Rendered {
	if (value === null || value === undefined || value === false) {
		return { nodes: [], owned: [] };
	}
	const list = readEach(value);
	if (list !== undefined) {
		// The rows are the list's, which removes them with itself.
		const nodes = eachNodes(
			list,
			cleanups,
			queue,
			document,
			(v, c, q) => renderValueIntoNodes(v, c, q).nodes,
		);
		return { nodes, owned: [] };
	}
	if (Array.isArray(value)) {
		const nodes: ChildNode[] = [];
		const owned: ChildNode[] = [];
		for (const item of value) {
			const part = renderValueIntoNodes(item, cleanups, queue);
			nodes.push(...part.nodes);
			owned.push(...part.owned);
		}
		return { nodes, owned };
	}
	if (isTemplateResult(value)) {
		return mount(value, cleanups, queue);
	}
	if (value instanceof Node) {
		if (isChildNode(value)) return { nodes: [value], owned: [value] };
		// A fragment is its children: inserting one empties it, so a range that
		// held the fragment would hold nothing.
		const nodes = Array.from(value.childNodes);
		return { nodes, owned: [...nodes] };
	}
	const node = document.createTextNode(String(value));
	return { nodes: [node], owned: [node] };
}

/**
 * @internal Give `el` the attribute a slot's value asks for, unless it holds
 * it already. A binding re-runs whenever anything it read changed; rewriting
 * an identical value still fires every MutationObserver and restarts CSS
 * transitions keyed on the attribute, and on hydration rewrote what the
 * server had just written. Says whether it wrote.
 *
 * `url` false: the template said this attribute never holds a URL. `fresh`:
 * the element was just cloned, so there is nothing of its own to compare with.
 */
export function writeAttribute(
	el: Element,
	name: string,
	v: unknown,
	url = true,
	fresh = false,
): boolean {
	assertNotMarkup(v);
	if (v === null || v === undefined || v === false) {
		if (!el.hasAttribute(name)) return false;
		el.removeAttribute(name);
		return true;
	}
	const text = v === true ? "" : String(v);
	const next = url ? guardUrlAttribute(el.localName, name, text) : text;
	if (!fresh && el.getAttribute(name) === next) return false;
	el.setAttribute(name, next);
	return true;
}

/** @internal {@link writeAttribute} for a `?name=` slot: present when truthy. */
export function writeBooleanAttribute(
	el: Element,
	name: string,
	v: unknown,
): boolean {
	if (Boolean(v) === el.hasAttribute(name)) return false;
	if (v) el.setAttribute(name, "");
	else el.removeAttribute(name);
	return true;
}

/**
 * @internal Follow a reactive element binding: `write` what `read` returns on
 * every run, and tell the re-render counter when a later run wrote something.
 */
export function bindElementEffect(
	el: Element,
	kind: "attribute" | "property",
	name: string,
	read: () => unknown,
	write: (v: unknown) => boolean,
	cleanups: Disposer[],
): void {
	let first = true;
	cleanups.push(
		effect(() => {
			const wrote = write(read());
			if (!first && wrote) probe.emit?.({ kind, target: el, name });
			first = false;
		}),
	);
}

/**
 * @internal {@link bindElementEffect} for a plain attribute, the binding most
 * templates have, with one function instead of three.
 */
export function bindAttribute(
	el: Element,
	name: string,
	value: unknown,
	cleanups: Disposer[],
	url = true,
	fresh = false,
): void {
	let first = true;
	cleanups.push(
		effect(() => {
			const wrote = writeAttribute(
				el,
				name,
				readValue(value),
				url,
				fresh && first,
			);
			if (!first && wrote) {
				probe.emit?.({ kind: "attribute", target: el, name });
			}
			first = false;
		}),
	);
}

/**
 * @internal A `.prop` writer that skips a value equal to the one it wrote
 * last. Compared with what it wrote, not with what the element holds: a
 * `.value` the user typed over is the user's until the bound value changes,
 * and a re-run caused by something else put the old value back over it.
 *
 * `hydrating`: the element came from the server, and the person may have
 * typed or clicked before the script ran. Its first value is then adopted
 * rather than written over (see `changedByUser`).
 */
export function propertyWriter(
	el: Element,
	name: string,
	hydrating = false,
): (v: unknown) => boolean {
	let last: { value: unknown } | undefined;
	let adopting = hydrating;
	return (v) => {
		assertPropertyValue(el, name, v);
		const next = guardUrlProperty(el.localName, name, v);
		if (last !== undefined && Object.is(last.value, next)) return false;
		last = { value: next };
		if (adopting) {
			adopting = false;
			if (changedByUser(el, name)) return false;
		}
		// Reflect.set writes the property without a cast.
		Reflect.set(el, name, next);
		return true;
	};
}

/**
 * Whether the person changed a form control's `value` or `checked` away from
 * what the markup holds. The server writes `.value` as an `<input>`'s
 * `value` attribute and as a `<textarea>`'s content, both read back as
 * `defaultValue`; `checked` and `selected` have their attribute twins too.
 */
function changedByUser(el: Element, name: string): boolean {
	if (name === "value") {
		if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)
			return el.value !== el.defaultValue;
		if (el instanceof HTMLSelectElement)
			return Array.from(el.options).some(
				(option) => option.selected !== option.defaultSelected,
			);
	}
	if (name === "checked" && el instanceof HTMLInputElement)
		return el.checked !== el.defaultChecked;
	return false;
}

/**
 * `motion=${…}` and `scroll-y=${value}` are bindings, not attributes: they
 * drive the element's style from motion values (see motionDom.ts). So is a
 * `style=${{ … }}` given an object: each property is bound on its own (see
 * styleDom.ts).
 */
export function bindsMotion(
	slot: AttrSlot,
	el: Element,
	value: unknown,
	cleanups: Disposer[],
): boolean {
	if (slot.staticParts !== undefined) return false;
	if (slot.name === "motion") {
		bindMotionDom(el, value, cleanups);
		return true;
	}
	if (slot.name === "scroll-y") {
		bindScrollDom(el, value, cleanups);
		return true;
	}
	if (slot.name === "style" && isStyleObject(value)) {
		bindStyleDom(el, value, cleanups);
		return true;
	}
	return false;
}

/**
 * `ref=${…}` is a binding too: it hands the element over once `queue` is
 * flushed (see ref.ts). Nothing of it goes in the markup.
 */
export function bindsRef(
	slot: AttrSlot,
	el: Element,
	value: unknown,
	cleanups: Disposer[],
	queue: MountQueue,
): boolean {
	if (slot.name !== "ref" || slot.staticParts !== undefined) return false;
	const attach = bindRef(el, value, cleanups);
	if (attach !== undefined) addRef(queue, attach);
	return true;
}

function applyAttrSlot(
	slot: AttrSlot,
	el: Element,
	value: unknown,
	cleanups: Disposer[],
): void {
	if (bindsMotion(slot, el, value, cleanups)) return;
	if (isSignal(value) || typeof value === "function") {
		bindAttribute(el, slot.name, value, cleanups, slot.url, true);
	} else {
		writeAttribute(el, slot.name, value, slot.url, true);
	}
}

function collectMultiAttr(
	slot: AttrSlot,
	el: Element,
	value: unknown,
	groups: Map<string, MultiAttrGroup>,
): void {
	if (!slot.staticParts) return;
	const key = `${slot.name}::${slot.path.join(".")}`;
	let group = groups.get(key);
	if (!group) {
		group = {
			el,
			name: slot.name,
			staticParts: slot.staticParts,
			values: [],
		};
		groups.set(key, group);
	}
	group.values.push(value);
}

function applyMultiAttrGroup(
	group: MultiAttrGroup,
	cleanups: Disposer[],
): void {
	function join(): string {
		let out = group.staticParts[0] ?? "";
		for (let i = 0; i < group.values.length; i++) {
			const v = readValue(group.values[i]);
			assertNotMarkup(v);
			out += v == null || v === false ? "" : String(v);
			out += group.staticParts[i + 1] ?? "";
		}
		return out;
	}

	const hasReactive = group.values.some(
		(v) => isSignal(v) || typeof v === "function",
	);
	// The guard sees the WHOLE value here — static parts and slots joined — which
	// is what a scheme check needs: it can only be at the start.
	const write = (joined: unknown): boolean => {
		const next = guardUrlAttribute(
			group.el.localName,
			group.name,
			String(joined),
		);
		if (group.el.getAttribute(group.name) === next) return false;
		group.el.setAttribute(group.name, next);
		return true;
	};
	if (hasReactive) {
		bindElementEffect(group.el, "attribute", group.name, join, write, cleanups);
	} else {
		write(join());
	}
}

function applyBooleanAttrSlot(
	slot: BooleanAttrSlot,
	el: Element,
	value: unknown,
	cleanups: Disposer[],
): void {
	const write = (v: unknown): boolean =>
		writeBooleanAttribute(el, slot.name, v);
	if (isSignal(value) || typeof value === "function") {
		bindElementEffect(
			el,
			"attribute",
			slot.name,
			() => readValue(value),
			write,
			cleanups,
		);
	} else {
		write(value);
	}
}

function applyPropSlot(
	slot: PropSlot,
	el: Element,
	value: unknown,
	cleanups: Disposer[],
): void {
	const write = propertyWriter(el, slot.name);
	if (isSignal(value) || typeof value === "function") {
		bindElementEffect(
			el,
			"property",
			slot.name,
			() => readValue(value),
			write,
			cleanups,
		);
	} else {
		write(value);
	}
}

function applyEventSlot(
	slot: EventSlot,
	el: Element,
	value: unknown,
	cleanups: Disposer[],
): void {
	if (typeof value !== "function") return;
	// `@longpress`, `@pan`, `@swipe`: recognized from pointer events, as orbit
	// recognizes them on the phone.
	const { type, modifiers } = eventBinding(slot.event);
	if (isGestureName(type)) {
		let spent = false;
		cleanups.push(
			bindGesture(el, type, (event) => {
				if (spent) return;
				spent = modifiers?.once === true;
				Reflect.apply(value, el, [event]);
			}),
		);
		return;
	}
	listen(el, slot.event, value, cleanups);
}

/**
 * Call `listener` as the DOM calls one: `this` is the element it is bound to.
 *
 * Its own function, so the handler closes over nothing else: the handler stays
 * on the element, and whoever still holds the element once it is disposed must
 * not hold what the listener closed over.
 */
function listen(
	el: Element,
	name: string,
	listener: CallableFunction | undefined,
	cleanups: Disposer[],
): void {
	const { type, modifiers } = eventBinding(name);
	const passes = modifiers && gate(modifiers);
	const click = type === "click";
	el.addEventListener(type, (event) => {
		if (listener === undefined) return;
		if (passes !== undefined && !passes(event)) return;
		// Where the click is in the element, as orbit's handlers read it.
		if (click) withLocation(event, el);
		Reflect.apply(listener, event.currentTarget, [event]);
	});
	// Left on the element, which this template made and which goes with it: a
	// list that empties took a listener off every row it was throwing away.
	cleanups.push(() => {
		listener = undefined;
	});
}

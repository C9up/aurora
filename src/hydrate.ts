/// <reference lib="dom" preserve="true" />
// This file uses browser globals. The reference pulls the DOM lib in for
// THIS file whatever `lib` the consumer configured, so a Node app
// typechecking against our sources does not trip over `window` —
// `types: "./src/index.ts"` means every consumer reads them.
/**
 * Hydration — adopt SSR-rendered HTML in the browser without rebuilding
 * the DOM.
 *
 * `hydrate(container, factory)` runs the same component factory used
 * server-side, recomputes the slot bindings, and attaches them to the
 * existing nodes. Where SSR emitted plain text for `${signal}`, hydrate
 * locates the same text node (via path resolution against the cloned
 * template) and starts an effect that updates it on signal change.
 *
 * Implementation note: we still run `getTemplate(strings)` to know
 * where each slot lives, then walk the LIVE container tree using the
 * same path. SSR output must match the shape of the parsed template
 * for hydration to find the right node — same constraint as React's
 * hydration mismatch warning.
 */

import { getTemplate } from "./compile.js";
import { bindTemplateContext, readComponentLifecycle } from "./component.js";
import { type EachList, readEach } from "./each.js";
import { eventBinding, gate } from "./eventModifiers.js";
import { bindGesture, isGestureName, withLocation } from "./gestures.js";
import { beginHydration, endHydration } from "./hydrationSignal.js";
import { withIdScope } from "./id.js";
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
	readValue,
	setOwner,
	signal,
	untrack,
} from "./reactive.js";
import {
	addHook,
	attachRefs,
	bindAttribute,
	bindEach,
	bindElementEffect,
	bindsMotion,
	bindsRef,
	type Disposer,
	deferRefs,
	type EachRow,
	eachNodes,
	endsWith,
	flushHooks,
	type MountQueue,
	mount,
	mountQueue,
	ownedBy,
	propertyWriter,
	runMountHooks,
	sameContent,
	writeBooleanAttribute,
} from "./render.js";
import { probe } from "./rerenders.js";
import { assertNotMarkup } from "./templateScanner.js";
import {
	type AttrSlot,
	type BooleanAttrSlot,
	type EventSlot,
	isTemplateResult,
	type NodePath,
	type PropSlot,
	type Slot,
	type TemplateResult,
} from "./types.js";
import { guardUrlAttribute, isUrlAttribute } from "./urlGuard.js";

/**
 * Process-scoped flag so the "reactive nested template not reactive
 * after hydration" warning fires once, not on every matching slot.
 * Only reached on LEGACY markup that predates SSR boundary markers
 * (the markered path keeps the subtree reactive — no warning).
 */
let nestedReactiveWarned = false;

/** @internal Reset the warn-once flag (tests). */
export function resetHydrateWarnings(): void {
	nestedReactiveWarned = false;
}

// Boundary-marker comment payloads (kept in sync with ssr.ts).
const SLOT_START = "$";
const SLOT_END = "/$";

/**
 * An SSR-emitted `<!--$-->…<!--/$-->` pair delimiting a reactive
 * structured slot's rendered subtree.
 */
interface MarkerPair {
	start: Comment;
	end: Comment;
}

/**
 * Document-ordered list of marker pairs + a consume cursor. Reactive
 * structured text slots consume pairs in hydration order, which matches
 * the document order of their `<!--$-->` start markers (a parent slot's
 * start precedes its children's, and hydration visits parents first).
 */
interface MarkerCursor {
	pairs: MarkerPair[];
	i: number;
	/**
	 * The Document this hydration root belongs to. Threaded through (not
	 * a module global) so concurrent `hydrate()` calls on different
	 * documents / iframes each create swapped-in text nodes in THEIR own
	 * document — a shared global would let a second root's document
	 * clobber the first's.
	 */
	doc: Document;
}

/**
 * Collect every `<!--$-->…<!--/$-->` pair under `container`, ordered by
 * the start marker's document position. Nesting is resolved with a
 * stack so an inner pair's start/end never cross an outer pair's.
 */
function collectMarkerPairs(container: Node): MarkerPair[] {
	// Depth-first, document-order walk. We DON'T use createTreeWalker:
	// some DOM implementations (happy-dom under vitest) ignore the
	// numeric `whatToShow` filter and yield nothing. A manual recursion
	// over childNodes is portable and visits comments in document order,
	// so the stack pairs each `<!--$-->` with its matching `<!--/$-->`.
	/** Listed when they open: the order hydration takes them in, parents first. */
	const opened: Array<{ start: Comment; end: Comment | undefined }> = [];
	const stack: Array<{ start: Comment; end: Comment | undefined }> = [];
	const visit = (node: Node): void => {
		if (isCommentNode(node)) {
			const c = node;
			if (c.data === SLOT_START) {
				const pair = { start: c, end: undefined };
				opened.push(pair);
				stack.push(pair);
			} else if (c.data === SLOT_END) {
				const pair = stack.pop();
				if (pair !== undefined) pair.end = c;
			}
			return;
		}
		for (
			let child = node.firstChild;
			child !== null;
			child = child.nextSibling
		) {
			visit(child);
		}
	};
	visit(container);
	const pairs: MarkerPair[] = [];
	for (const { start, end } of opened) {
		if (end !== undefined) pairs.push({ start, end });
	}
	return pairs;
}

/** Render a value (template / array / scalar) to detached client nodes. */
function renderValueToNodes(
	value: unknown,
	cleanups: Disposer[],
	queue: MountQueue,
	doc: Document,
): readonly ChildNode[] {
	if (value === null || value === undefined || value === false) return [];
	const list = readEach(value);
	if (list !== undefined) {
		return eachNodes(list, cleanups, queue, doc, (rowValue, c, q) =>
			renderValueToNodes(rowValue, c, q, doc),
		);
	}
	if (Array.isArray(value)) {
		const out: ChildNode[] = [];
		for (const item of value) {
			out.push(...renderValueToNodes(item, cleanups, queue, doc));
		}
		return out;
	}
	if (isTemplateResult(value)) {
		// Collect into the queue we were handed. Whoever calls this owns the
		// queue, because only they know when the nodes reach the document —
		// an `onMount` that measures or positions has to see a live node.
		return mount(value, cleanups, queue).nodes;
	}
	if (value instanceof Node) {
		// A fragment is its children: inserting one empties it, so a range that
		// held the fragment would hold nothing.
		return isChildNode(value) ? [value] : Array.from(value.childNodes);
	}
	return [doc.createTextNode(String(value))];
}

/**
 * Wire a reactive structured slot (signal/function → nested template or
 * array) using its SSR boundary-marker pair. The first run hydrates the
 * initial value against the captured SSR nodes (reusing server markup,
 * no flash); every subsequent signal change disposes the old subtree
 * and client-renders the new value into the same `<!--$-->…<!--/$-->`
 * range — so the DOM stays correct on branch changes instead of going
 * stale.
 */
function hydrateReactiveStructured(
	fn: () => unknown,
	pair: MarkerPair,
	cleanups: Disposer[],
	queue: MountQueue,
	markerCursor: MarkerCursor,
): void {
	const { end } = pair;
	// Only for the first run, which adopts them; released after it, or the
	// effect would hold the server's page for as long as the root lives — long
	// after a swap removed it.
	let serverNodes = rangeOf(pair);
	let localCleanups: Disposer[] = [];
	let firstRun = true;
	/** What the slot shows now, to leave it alone when the next value renders the same. */
	let shown: unknown;

	// Only the accessor is a dependency of the slot. What showing its value
	// reads — the `onMount` of what it swapped in — belongs to that component.
	const show = (next: unknown): void => {
		if (!firstRun && sameContent(shown, next)) return;
		const previous = shown;
		shown = next;
		if (firstRun) {
			firstRun = false;
			// Reuse SSR markup: hydrate reactive bindings INSIDE the nested
			// value against the captured nodes. Inner boundary markers are
			// consumed from the same cursor (document order) — for an ARRAY this
			// MUST recurse into every item, else the items' marker pairs go
			// unconsumed and the cursor desyncs, wiring slots AFTER the list to
			// the wrong range (SSR list "present but not painted").
			// This slot's own queue even while hydrating, because the
			// TEARDOWNS belong to the slot: the next swap must dispose what it
			// replaces. Left on the root's list, a surface hydrated here kept
			// its subscription until the whole page unmounted — and the swap
			// that removed its nodes never told it so.
			const own = mountQueue(queue.flushed);
			// A later swap takes another list.
			const cleanups = localCleanups;
			const list = readEach(next);
			if (list !== undefined) {
				// A keyed list the accessor returned: adopt the server's rows in this
				// range and keep them by key until the accessor swaps it out.
				bindEach(list, end, localCleanups, own, {
					build: (value, rowCleanups, rowQueue) =>
						renderValueToNodes(value, rowCleanups, rowQueue, markerCursor.doc),
					adopt: (items, rows, skip) =>
						adoptEachRows(
							rows,
							items,
							rangeOf(pair).filter((n) => !skip.has(n)),
							own,
							markerCursor,
						),
				});
			} else if (isTemplateResult(next)) {
				hydrateTemplateResult(
					next,
					serverNodes,
					localCleanups,
					own,
					markerCursor,
				);
			} else if (Array.isArray(next)) {
				hydrateArrayItems(next, serverNodes, localCleanups, own, markerCursor);
			}
			serverNodes = [];
			// The nodes are the server's and already in the document, so the
			// hooks could run now — but the root has not finished adopting the
			// tree, and an `onMount` that reads a sibling must not see a half
			// hydrated one. One wrapper carries them into the root's flush; it
			// returns nothing, because the real teardowns go to this slot.
			// It marks the slot's queue flushed too, for a slot nested in it that
			// swaps later (see render.ts).
			endsWith(own, cleanups);
			deferRefs(own, queue);
			addHook(queue, () => flushHooks(own, cleanups));
			return;
		}
		probe.emit?.({ kind: "slot", target: end.parentElement ?? undefined });
		// A scalar replacing a scalar: the range holds one text node, which
		// takes the new text in place.
		const range = rangeOf(pair);
		const only = range[0];
		if (
			isTextScalar(previous) &&
			isTextScalar(next) &&
			range.length === 1 &&
			only !== undefined &&
			isTextNode(only)
		) {
			only.data = String(next);
			return;
		}
		// Signal changed post-hydration: tear down the old subtree's
		// effects/listeners, drop its nodes, client-render the new value
		// into the same marker range.
		endAll(localCleanups.splice(0));
		const cleanups: Disposer[] = [];
		localCleanups = cleanups;
		clearRange(pair);
		const parent = end.parentNode;
		if (parent === null) return;
		// This slot's own queue, inheriting `flushed`. Handing the root's list
		// over was the bug: nothing drains it once hydration is done, so a
		// component built by a slot that changed LATER ran its setup and never
		// its `onMount`. A component whose whole job happens in `onMount` —
		// a floating surface that only starts reacting once it is in the
		// document — therefore never appeared at all.
		//
		// Not flushed while the new value is built, though: it sits in detached
		// nodes until the insertion below, and a slot nested in it that saw
		// `flushed = true` ran its `onMount` before anything reached the
		// document (see `set()` in render.ts).
		const own = mountQueue();
		const fresh = renderValueToNodes(next, cleanups, own, markerCursor.doc);
		for (const n of fresh) parent.insertBefore(n, end);
		endsWith(own, cleanups);
		if (queue.flushed) {
			// After insertion, as at the root. The teardowns go to this slot's
			// cleanups: the next swap must dispose what it replaces.
			flushHooks(own, cleanups);
		} else {
			// Still building the initial tree — the root's flush is coming, and
			// it marks this queue flushed for the slots nested in it.
			deferRefs(own, queue);
			addHook(queue, () => flushHooks(own, cleanups));
		}
	};
	const dispose = effect(() => {
		const next = fn();
		untrack(() => show(next));
	});

	cleanups.push(() => {
		dispose();
		endAll(localCleanups.splice(0));
	});
}

/** A value a slot renders as one text node. */
function isTextScalar(
	value: unknown,
): value is string | number | bigint | true {
	return (
		typeof value === "string" ||
		typeof value === "number" ||
		typeof value === "bigint" ||
		value === true
	);
}

/**
 * Remove everything between a slot's markers.
 *
 * Not only what the slot last rendered: a slot nested at the head of that
 * content may have swapped its own nodes since, and those sit in the range
 * too — removing the first render's nodes left them on screen.
 */
function clearRange({ start, end }: MarkerPair): void {
	// Malformed markup can pair markers across parents; walking siblings from
	// `start` would then run past the slot.
	if (start.parentNode === null || start.parentNode !== end.parentNode) return;
	for (
		let n = start.nextSibling;
		n !== null && n !== end;
		n = start.nextSibling
	) {
		n.remove();
	}
}

/**
 * Top-level live (SSR) node count a value contributes inside an array slot: a
 * TemplateResult contributes its template's root-node count, a nested array the
 * sum of its items, a non-empty scalar one text node, null/undefined/false none.
 * Used to slice the array's range per item during hydration.
 */
function liveNodeCount(value: unknown): number {
	if (value === null || value === undefined || value === false) return 0;
	if (isTemplateResult(value)) {
		return getTemplate(value.strings).element.content.childNodes.length;
	}
	if (Array.isArray(value)) {
		let n = 0;
		for (const v of value) n += liveNodeCount(v);
		return n;
	}
	return 1; // scalar → one inlined text node
}

/**
 * The first and last top-level nodes an item contributes to the live DOM, as
 * node types.
 *
 * Needed because the browser MERGES adjacent text nodes when it parses the SSR
 * HTML. Two items whose markup touches — one ending in text, the next starting
 * with text — share a single live node at their boundary, and counting them
 * separately shifts every following item by one. That is why a list of one
 * hydrates and a list of two does not: with one item there is no boundary.
 *
 * Read from the parsed TEMPLATE, which is what both sides agree on: a slot that
 * renders to nothing still occupies a comment-marked range, and comments never
 * merge with text.
 */
function edgeNodeTypes(value: unknown): { first: number; last: number } | null {
	if (value === null || value === undefined || value === false) return null;
	if (isTemplateResult(value)) {
		const children = getTemplate(value.strings).element.content.childNodes;
		const first = children[0];
		const last = children[children.length - 1];
		if (!first || !last) return null;
		return { first: first.nodeType, last: last.nodeType };
	}
	if (Array.isArray(value)) {
		// A nested array's edges are its own first and last contributing items.
		let first: number | null = null;
		let last: number | null = null;
		for (const v of value) {
			const edges = edgeNodeTypes(v);
			if (!edges) continue;
			if (first === null) first = edges.first;
			last = edges.last;
		}
		return first === null || last === null ? null : { first, last };
	}
	// Scalar — inlined as one text node, so it merges on both sides.
	return { first: 3 /* Text */, last: 3 /* Text */ };
}

/**
 * Hydrate the items of a reactive array against the SSR nodes inside its marker
 * range. Each item is hydrated against its own slice of the (marker-collapsed)
 * range, IN ORDER, so every item's inner marker pairs are consumed in document
 * order and the global cursor stays aligned for slots AFTER the list.
 *
 * Item templates used to need a shape — single root, no surrounding whitespace,
 * no bare adjacent scalars — because the slice was a straight node count and
 * the browser merges adjacent text nodes. A prettier-formatted item template
 * was enough to break it, silently, from the second item onwards. The boundary
 * is now accounted for (see `edgeNodeTypes`), so any item shape hydrates.
 */
function hydrateArrayItems(
	items: unknown[],
	rangeNodes: ChildNode[],
	cleanups: Disposer[],
	queue: MountQueue,
	markerCursor: MarkerCursor,
): void {
	const units = markerUnits(rangeNodes);
	let offset = 0;
	/** The node type the previous item ended on, for the merge check below. */
	let previousLast: number | null = null;
	for (const item of items) {
		const count = liveNodeCount(item);
		const edges = edgeNodeTypes(item);
		// Text-node merge at the item boundary: the previous item's trailing
		// text and this one's leading text are ONE node in the live DOM, so this
		// item starts where the previous one appeared to end. Without this the
		// slice slides by one per boundary and every item after the first
		// resolves its slot paths against the wrong nodes — reported as
		// "slot 0 (attr) path 1.0 not found", once per slot per item.
		if (previousLast === 3 && edges?.first === 3) offset -= 1;
		if (isTemplateResult(item)) {
			hydrateTemplateResult(
				item,
				unitNodes(units, offset, offset + count),
				cleanups,
				queue,
				markerCursor,
			);
		} else if (Array.isArray(item)) {
			hydrateArrayItems(
				item,
				unitNodes(units, offset, offset + count),
				cleanups,
				queue,
				markerCursor,
			);
		}
		offset += count;
		// An item that contributes nothing (null/false) leaves the boundary
		// where the last CONTRIBUTING item put it.
		if (edges) previousLast = edges.last;
	}
}

/**
 * Wire a keyed list to its SSR range: the first run adopts the server's rows,
 * each against its own nodes, and every later change keeps rows by key (see
 * `bindEach`) — a row the server rendered is kept like any other.
 */
function hydrateEach(
	list: EachList,
	pair: MarkerPair,
	cleanups: Disposer[],
	queue: MountQueue,
	markerCursor: MarkerCursor,
): void {
	bindEach(list, pair.end, cleanups, queue, {
		build: (value, rowCleanups, rowQueue) =>
			renderValueToNodes(value, rowCleanups, rowQueue, markerCursor.doc),
		// The range is read when the list adopts — synchronously, on its first
		// run — not captured beforehand: an array of the server's nodes in this
		// scope would live as long as `build`, which shares its closure context,
		// and keep every row the list removes later.
		// A lazy list hands its window's list and its spacers, left out.
		adopt: (items, rows, skip) =>
			adoptEachRows(
				rows,
				items,
				rangeOf(pair).filter((n) => !skip.has(n)),
				queue,
				markerCursor,
			),
	});
}

/** The nodes between a slot's markers, as they stand now. */
function rangeOf({ start, end }: MarkerPair): ChildNode[] {
	const range: ChildNode[] = [];
	for (let n = start.nextSibling; n !== null && n !== end; n = n.nextSibling) {
		range.push(n);
	}
	return range;
}

/**
 * Hydrate a keyed list's rows against the server's range, and say which nodes
 * each row owns — the slicing of `hydrateArrayItems`, kept per row.
 *
 * A row owns its raw nodes, inner marker ranges included, so moving it later
 * moves all of it. Where the browser merged the text at a boundary between two
 * rows into one node, that node goes to the earlier row.
 */
function adoptEachRows(
	list: EachList,
	items: readonly unknown[],
	range: ChildNode[],
	queue: MountQueue,
	markerCursor: MarkerCursor,
): EachRow[] {
	const units = markerUnits(range);
	/** Where each unit starts in `range`. */
	const unitStarts: number[] = [];
	let length = 0;
	for (const unit of units) {
		unitStarts.push(length);
		length += unit.length;
	}

	const rows: EachRow[] = [];
	/** Where each row's own nodes start in `range`, or undefined for none. */
	const starts: Array<number | undefined> = [];
	let offset = 0;
	let previousLast: number | null = null;
	for (const [i, item] of items.entries()) {
		const row: EachRow = {
			item: signal(item),
			index: signal(i),
			nodes: [],
			lone: false,
			cleanups: [],
		};
		// Its own owner: the list adopts inside its effect, which would end the
		// row's effects at the next change of the array (see `ownedBy`).
		const own = mountQueue(queue.flushed);
		const { count, merged, from, edges } = ownedBy(row.cleanups, () => {
			const value = list.run(() => list.render(row.item, row.index));
			const count = liveNodeCount(value);
			const edges = edgeNodeTypes(value);
			const merged = previousLast === 3 && edges?.first === 3;
			if (merged) offset -= 1;
			const slice = unitNodes(units, offset, offset + count);
			if (isTemplateResult(value)) {
				row.lone = getTemplate(value.strings).walk.root !== undefined;
				hydrateTemplateResult(value, slice, row.cleanups, own, markerCursor);
			} else if (Array.isArray(value)) {
				hydrateArrayItems(value, slice, row.cleanups, own, markerCursor);
			}
			return { count, merged, from: offset, edges };
		});
		endsWith(own, row.cleanups);
		deferRefs(own, queue);
		addHook(queue, () => flushHooks(own, row.cleanups));
		const start = unitStarts[from];
		starts.push(
			start === undefined || count === 0 ? undefined : start + (merged ? 1 : 0),
		);
		offset += count;
		if (edges) previousLast = edges.last;
		rows.push(row);
	}

	// A row's nodes run from its start to the next row's start.
	let next = range.length;
	for (let r = rows.length - 1; r >= 0; r--) {
		const start = starts[r];
		const row = rows[r];
		if (start === undefined || row === undefined) continue;
		row.nodes = range.slice(start, Math.max(start, next));
		next = start;
	}
	for (const row of rows) {
		const only = row.nodes[0];
		row.lone &&=
			row.nodes.length === 1 && only !== undefined && isElementNode(only);
	}
	return rows;
}

/**
 * Adopt SSR markup inside `container`. `factory` is the same function
 * that was rendered server-side — its output (a TemplateResult tree)
 * tells hydrate which slots to wire.
 *
 * Returns a `Disposer` that detaches every effect and event listener,
 * leaving the DOM in place.
 */
export interface HydrateOptions {
	/**
	 * The namespace for the ids this root mints, when it is not the container's
	 * own element id.
	 *
	 * The default suits a page: `renderPage` namespaces by the root element's id
	 * and its bootstrap hydrates that same element, so both sides agree without
	 * anything being passed. A live component's container is named by the
	 * application, not the server, so `liveClient` passes its session id instead
	 * — the one string the mount response already carries to both sides.
	 */
	idScope?: string;
}

export function hydrate(
	container: Element,
	factory: () => TemplateResult,
	options: HydrateOptions = {},
): Disposer {
	// The browser pass mints ids here, so it borrows a counter namespaced the way
	// the server's pass was. It BORROWS one rather than resetting the ambient one,
	// which is what let a second root on the page mint the ids the first was
	// already using: `resetIds()` on a shared counter hands every root the same
	// sequence, so two elements ended up with one id and `byId` answered with
	// whichever came first in the document.
	return withIdScope(options.idScope ?? container.id, () => {
		// Announce the phase around the work, not inside it: `aurora:hydrate` fires
		// for this root either way, and `aurora:load` once the page settles. A
		// signal withheld on failure would turn a race into a silent hang.
		beginHydration();
		try {
			return hydrateRoot(container, factory);
		} catch (error) {
			endHydration(container, error);
			throw error;
		}
	});
}

function hydrateRoot(
	container: Element,
	factory: () => TemplateResult,
): Disposer {
	const cleanups: Disposer[] = [];
	// `flushed` flips below, once the loop has run what hydration collected.
	// Everything built after that point — a reactive slot swapping its content
	// when data arrives — sees a queue nobody is going to drain for it, and
	// runs its own hooks instead.
	const queue = mountQueue();
	const markerCursor: MarkerCursor = {
		pairs: collectMarkerPairs(container),
		i: 0,
		doc: container.ownerDocument ?? document,
	};
	// Untracked, hooks included, as `render()`: a root is its own even when an
	// effect hydrates it.
	// Unowned as well: only the disposer below ends a root (see `render()`).
	untrack(() => {
		const previousOwner = setOwner(undefined);
		try {
			hydrateTemplateResult(
				factory(),
				Array.from(container.childNodes),
				cleanups,
				queue,
				markerCursor,
			);
		} finally {
			setOwner(previousOwner);
		}
		// Every slot has taken its pair. The cursor stays reachable from the
		// slots that swap later (for its document), and pairs found inside a
		// page a slot replaced would hold that page in memory through their
		// markers.
		markerCursor.pairs = [];
		attachRefs(queue);
		if (queue.hooks !== undefined) runMountHooks(queue.hooks, cleanups);
		queue.hooks = undefined;
		queue.refs = undefined;
		queue.flushed = true;
	});
	// The root is adopted: mount hooks have run and every effect is wired.
	endHydration(container);

	let disposed = false;
	return () => {
		if (disposed) return;
		disposed = true;
		// Untracked and in one update, as `render()`'s: the teardowns run inside
		// whatever effect disposes the root.
		untrack(() => batch(() => endAll(cleanups.splice(0))));
	};
}

/**
 * Hydrate a TemplateResult against a list of live root nodes. The list
 * is sliced as we consume children — text-slot anchors don't exist in
 * the SSR output (we inlined the value), so we count text-slot
 * boundaries by reading the static `strings` between values.
 */
function hydrateTemplateResult(
	result: TemplateResult,
	liveNodes: ChildNode[],
	cleanups: Disposer[],
	queue: MountQueue,
	markerCursor: MarkerCursor,
): void {
	const lifecycle = readComponentLifecycle(result);
	if (lifecycle) {
		for (const hook of lifecycle.mountHooks) addHook(queue, hook);
		for (const c of lifecycle.cleanups) cleanups.push(c);
	}

	// Hydration walks via the SAME path resolver as render, but against
	// a synthetic root that mimics the parsed template's child list.
	const tpl = getTemplate(result.strings);

	// An attribute interpolating several slots — `class="static ${a} ${b}"` — is
	// ONE attribute value built from all of them plus the static segments in
	// between. Binding each slot on its own would have the last writer win and
	// wipe the statics, which is what render.ts already avoids server-side.
	let multiGroups: Map<string, MultiAttrGroup> | undefined;

	const live = new LiveNodes(liveNodes);
	for (const [i, slot] of tpl.slots.entries()) {
		const liveNode = live.at(slot.path);
		if (!liveNode) {
			// Path missed in the live DOM — SSR markup diverges from the
			// parsed template's shape. Surfacing the mismatch beats silent
			// dead bindings: a stale slot doesn't update, but the developer
			// has no clue why until they hit print-line debugging.
			if (typeof console !== "undefined") {
				console.warn(
					`[aurora] hydration mismatch: slot ${i} (${slot.kind}) path ${slot.path.join(".")} not found in live DOM — SSR markup may diverge from the client template (did you forget to rerender after a server change?)`,
				);
			}
			continue;
		}
		if (slot.kind === "attr" && slot.staticParts !== undefined) {
			if (isElementNode(liveNode)) {
				multiGroups ??= new Map();
				collectMultiAttr(slot, liveNode, result.values[i], multiGroups);
			}
			continue;
		}
		hydrateSlot(
			slot,
			liveNode,
			slot.kind === "text"
				? bindTemplateContext(result, result.values[i])
				: result.values[i],
			cleanups,
			queue,
			markerCursor,
		);
	}

	if (multiGroups === undefined) return;
	for (const group of multiGroups.values()) {
		applyMultiAttrGroup(group, cleanups);
	}
}

/** One attribute whose value is assembled from several slots. */
interface MultiAttrGroup {
	el: Element;
	name: string;
	staticParts: readonly string[];
	values: unknown[];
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
		group = { el, name: slot.name, staticParts: slot.staticParts, values: [] };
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
			const v = group.values[i];
			const resolved = readValue(v);
			assertNotMarkup(resolved);
			out += resolved == null || resolved === false ? "" : String(resolved);
			out += group.staticParts[i + 1] ?? "";
		}
		return out;
	}

	const hasReactive = group.values.some(
		(v) => isSignal(v) || typeof v === "function",
	);
	if (hasReactive) {
		// SSR already wrote the joined value; re-joining on every tick is what
		// keeps the statics in place when only one part changes. Written only
		// when it differs, so the first run leaves the server's value alone.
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
		bindElementEffect(group.el, "attribute", group.name, join, write, cleanups);
	}
	// Fully static groups need nothing: SSR wrote the final value.
}

/**
 * Collapse each top-level `<!--$-->…<!--/$-->` range in `nodes` to a SINGLE
 * entry (its start marker), dropping the in-range content + end marker from the
 * count. SSR expands a structured slot (reactive OR a direct nested template)
 * to a node RANGE, but the parsed client template counts every slot as exactly
 * ONE comment node — so without this collapse the extra range nodes shift the
 * childNode index of every FOLLOWING sibling slot (dead bindings / "slot path
 * not found"). Nested ranges (depth > 0) are skipped wholesale: they belong to
 * the outer slot's content and are hydrated when we recurse into it.
 */
function collapseMarkerRanges(nodes: ChildNode[]): ChildNode[] {
	const out: ChildNode[] = [];
	let depth = 0;
	for (const n of nodes) {
		if (isCommentNode(n)) {
			const data = n.data;
			if (data === SLOT_START) {
				if (depth === 0) out.push(n); // the whole range counts as one node
				depth += 1;
				continue;
			}
			if (data === SLOT_END) {
				if (depth > 0) depth -= 1;
				continue;
			}
		}
		if (depth === 0) out.push(n);
	}
	return out;
}

/**
 * `nodes` cut into the units `collapseMarkerRanges` counts: a marker range
 * whole, from its opening comment to its closing one, or a single node.
 *
 * What a list hands each item: its units, raw. The collapsed list is for
 * counting only — an item collapses its own nodes, and handed the collapsed
 * list it collapsed them a second time: an opening comment whose closing one
 * was already gone held the depth open and swallowed the item's next slot, so
 * an item that was a fragment of two slots shifted every path after it.
 */
function markerUnits(nodes: ChildNode[]): ChildNode[][] {
	const units: ChildNode[][] = [];
	let depth = 0;
	for (const n of nodes) {
		const data = isCommentNode(n) ? n.data : undefined;
		if (depth === 0) units.push([n]);
		else units[units.length - 1]?.push(n);
		if (data === SLOT_START) depth += 1;
		else if (data === SLOT_END && depth > 0) depth -= 1;
	}
	return units;
}

/** The raw nodes of `units[from]` to `units[to - 1]`. */
function unitNodes(
	units: ChildNode[][],
	from: number,
	to: number,
): ChildNode[] {
	const only = units[from];
	return to - from === 1 && only !== undefined
		? only
		: units.slice(from, to).flat();
}

/**
 * Finds a template's slots in the LIVE DOM, by path: the first step counts the
 * template's own nodes, the others the children of the node before.
 *
 * A marker range counts as one node at every level, as in the parsed template
 * (see `collapseMarkerRanges`). Slots come in document order, so each search
 * resumes where the last one stopped: starting over listed the children of
 * every ancestor again, for each slot.
 */
class LiveNodes {
	readonly #roots: readonly ChildNode[];
	/** The last path found, and the node at each of its steps. */
	readonly #steps: number[] = [];
	readonly #nodes: ChildNode[] = [];

	constructor(rootNodes: ChildNode[]) {
		this.#roots = collapseMarkerRanges(rootNodes);
	}

	/** The node at `path`, or null where the markup diverges from the template. */
	at(path: NodePath): Node | null {
		const steps = this.#steps;
		const nodes = this.#nodes;
		let depth = 0;
		while (depth < path.length && steps[depth] === path[depth]) depth++;
		for (; depth < path.length; depth++) {
			const step = path[depth] ?? 0;
			const near = steps[depth];
			const from = nodes[depth];
			const parent: Node | undefined = nodes[depth - 1];
			// What was found below belongs to another branch.
			steps.length = depth;
			nodes.length = depth;
			let node: ChildNode | null | undefined;
			if (depth === 0) node = this.#roots[step];
			else if (
				near !== undefined &&
				near < step &&
				from !== undefined &&
				// Not if binding its slot replaced it.
				from.parentNode === parent
			) {
				node = sibling(nextUnit(from), step - near - 1);
			} else node = sibling(firstUnit(parent), step);
			if (node === null || node === undefined) return null;
			steps.push(step);
			nodes.push(node);
		}
		return nodes[path.length - 1] ?? null;
	}
}

/** The first child of `parent` that counts: a stray closing marker does not. */
function firstUnit(parent: Node | undefined): ChildNode | null {
	return skipClosing(parent?.firstChild ?? null);
}

/** What follows `node`, or the whole range when `node` opens one. */
function nextUnit(node: ChildNode): ChildNode | null {
	let depth = isCommentNode(node) && node.data === SLOT_START ? 1 : 0;
	let next = node.nextSibling;
	for (; next !== null && depth > 0; next = next.nextSibling) {
		if (!isCommentNode(next)) continue;
		if (next.data === SLOT_START) depth++;
		else if (next.data === SLOT_END) depth--;
	}
	return skipClosing(next);
}

function skipClosing(node: ChildNode | null): ChildNode | null {
	let n = node;
	while (n !== null && isCommentNode(n) && n.data === SLOT_END) {
		n = n.nextSibling;
	}
	return n;
}

/** The unit `count` places after `node`. */
function sibling(node: ChildNode | null, count: number): ChildNode | null {
	let n = node;
	for (let i = 0; i < count && n !== null; i++) n = nextUnit(n);
	return n;
}

function hydrateSlot(
	slot: Slot,
	node: Node,
	value: unknown,
	cleanups: Disposer[],
	queue: MountQueue,
	markerCursor: MarkerCursor,
): void {
	// Type guard: an attr/bool/prop/event slot needs an Element. On a SSR↔client
	// structural desync the path can resolve to an EXISTING node of the wrong
	// type (Text/Comment); casting it to Element and calling setAttribute would
	// throw "setAttribute is not a function". Skip the binding (fail-soft) rather
	// than crash hydration. Text slots accept text/comment/element, so they pass.
	if (slot.kind === "text") {
		hydrateTextSlot(node, value, cleanups, queue, markerCursor);
		return;
	}
	if (!isElementNode(node)) {
		if (typeof console !== "undefined") {
			console.warn(
				`[aurora] hydrate: slot (${slot.kind}) path ${slot.path.join(".")} resolved to a non-element node — skipping binding`,
			);
		}
		return;
	}
	switch (slot.kind) {
		case "attr":
			if (bindsRef(slot, node, value, cleanups, queue)) return;
			hydrateAttrSlot(slot, node, value, cleanups);
			return;
		case "boolean-attr":
			hydrateBooleanAttrSlot(slot, node, value, cleanups);
			return;
		case "prop":
			hydratePropSlot(slot, node, value, cleanups);
			return;
		case "event":
			hydrateEventSlot(slot, node, value, cleanups);
			return;
	}
}

/**
 * Hydrate a text slot against its SSR boundary-marker pair. A reactive slot
 * (signal/function) always goes through the swap-capable structured path so a
 * value that changes type (scalar ↔ template ↔ array) re-renders correctly; a
 * direct template/array adopts its SSR range once; a static scalar is left as-is.
 */
function hydrateTextSlot(
	commentMarker: Node,
	value: unknown,
	cleanups: Disposer[],
	queue: MountQueue,
	markerCursor: MarkerCursor,
): void {
	// Every text slot is SSR-wrapped in a <!--$-->…<!--/$--> pair, and its path
	// resolves (via collapseMarkerRanges) to the start marker. Consume the
	// matching pair in document order and bind within its range.
	const pair = markerCursor.pairs[markerCursor.i];
	if (pair === undefined) {
		// Legacy markup without per-slot markers (mismatched older SSR build).
		legacyHydrateTextSlot(commentMarker, value, cleanups, queue, markerCursor);
		return;
	}
	markerCursor.i += 1;

	const list = readEach(value);
	if (list !== undefined) {
		hydrateEach(list, pair, cleanups, queue, markerCursor);
		return;
	}

	const reactiveFn =
		typeof value === "function" ? (): unknown => readValue(value) : null;

	// Reactive slot — its value TYPE can change across renders (scalar ↔ template
	// ↔ array), e.g. `${() => collapsed() ? '' : html`<span>…</span>`}`. Always
	// use the swap-capable structured path: its effect re-renders the value
	// (whatever type) into the marker range via renderValueToNodes. Locking a
	// reactive slot to a scalar text-node effect (based on its FIRST value) would
	// String() a later template/array into "[object Object]".
	if (reactiveFn) {
		hydrateReactiveStructured(reactiveFn, pair, cleanups, queue, markerCursor);
		return;
	}

	// Non-reactive (direct) value — adopt the SSR range once.
	if (isTemplateResult(value) || Array.isArray(value)) {
		const range: ChildNode[] = [];
		for (
			let n = pair.start.nextSibling;
			n !== null && n !== pair.end;
			n = n.nextSibling
		) {
			range.push(n);
		}
		if (isTemplateResult(value)) {
			hydrateTemplateResult(value, range, cleanups, queue, markerCursor);
		} else if (Array.isArray(value)) {
			// Direct array — hydrate each item so its inner marker pairs are
			// consumed and the cursor stays aligned.
			hydrateArrayItems(value, range, cleanups, queue, markerCursor);
		}
	}
	// else: static scalar — already rendered between the markers.
}

/**
 * Pre-marker fallback — best-effort hydration when the SSR markup carries no
 * per-slot boundary markers (a mismatched older SSR build). Current builds wrap
 * every text slot, so this path is dead for matched server/client versions.
 */
function legacyHydrateTextSlot(
	commentMarker: Node,
	value: unknown,
	cleanups: Disposer[],
	queue: MountQueue,
	markerCursor: MarkerCursor,
): void {
	if (typeof value === "function") {
		const fn = (): unknown => readValue(value);
		// First, evaluate eagerly to detect a structured value (nested
		// TemplateResult / array) — those need a SWAP on change, which
		// means a node range, which the SSR boundary markers give us.
		const first = fn();
		if (isTemplateResult(first) || Array.isArray(first)) {
			const pair = markerCursor.pairs[markerCursor.i];
			if (pair !== undefined) {
				markerCursor.i += 1;
				hydrateReactiveStructured(fn, pair, cleanups, queue, markerCursor);
				return;
			}
			// LEGACY markup (no boundary markers — produced by an older
			// SSR build): we can't locate the subtree's range, so we
			// hydrate once and warn that the subtree won't stay reactive.
			// Fresh SSR always emits markers, so this path is dead for
			// matched server/client builds.
			if (!nestedReactiveWarned && typeof console !== "undefined") {
				nestedReactiveWarned = true;
				console.warn(
					"[aurora] a reactive expression hydrated to a nested template but " +
						"the SSR markup has no boundary markers — the subtree will not update " +
						"on signal changes. Re-render with a current @c9up/aurora SSR build.",
				);
			}
			if (isTemplateResult(first) && isChildNode(commentMarker)) {
				hydrateTemplateResult(
					first,
					[commentMarker],
					cleanups,
					queue,
					markerCursor,
				);
			}
			return;
		}
		const before = commentMarker.previousSibling;
		let textNode = isTextNode(commentMarker)
			? commentMarker
			: before !== null && isTextNode(before)
				? before
				: null;
		if (
			!textNode &&
			commentMarker.nodeType === 8 /* Comment */ &&
			commentMarker.parentNode
		) {
			// Empty SSR text slot: a `<!---->` placeholder holds the position
			// (see ssr.ts). Materialize the reactive text node there — node
			// count stays 1, so sibling slot paths remain aligned.
			const fresh = (commentMarker.ownerDocument ?? document).createTextNode(
				"",
			);
			commentMarker.parentNode.replaceChild(fresh, commentMarker);
			textNode = fresh;
		}
		if (!textNode) return;
		const dispose = effect(() => {
			const v = fn();
			textNode.data = v == null || v === false ? "" : String(v);
		});
		cleanups.push(dispose);
		return;
	}
	if (isTemplateResult(value)) {
		// DIRECT nested template (component composition, `${Layout({…})}`). SSR
		// wrapped it in a boundary-marker pair (same scheme as a reactive
		// structured slot). Consume the pair in document order and hydrate the
		// nested template against its captured range — wiring inner bindings to
		// the SSR nodes and keeping the marker cursor aligned.
		const pair = markerCursor.pairs[markerCursor.i];
		if (pair !== undefined) {
			markerCursor.i += 1;
			const range: ChildNode[] = [];
			for (
				let n = pair.start.nextSibling;
				n !== null && n !== pair.end;
				n = n.nextSibling
			) {
				range.push(n);
			}
			hydrateTemplateResult(value, range, cleanups, queue, markerCursor);
			return;
		}
		// Legacy markup without markers (older SSR build): best-effort against
		// the single resolved node.
		if (isChildNode(commentMarker)) {
			hydrateTemplateResult(
				value,
				[commentMarker],
				cleanups,
				queue,
				markerCursor,
			);
		}
		return;
	}
	// Static value — SSR rendered it once and we don't need to do
	// anything. The text already lives in the DOM.
}

function hydrateAttrSlot(
	slot: AttrSlot,
	el: Element,
	value: unknown,
	cleanups: Disposer[],
): void {
	// The server wrote nothing for these, or a style object's first values: they
	// bind now, on the client.
	if (bindsMotion(slot, el, value, cleanups)) return;
	// Written only when it differs from what the element holds, so the first
	// run leaves the attribute the server wrote alone.
	if (isSignal(value) || typeof value === "function") {
		// Asked of the element found, not of the template: this one is the server's.
		const url = isUrlAttribute(el.localName, slot.name);
		bindAttribute(el, slot.name, value, cleanups, url);
	}
	// Static attrs need no hydration — SSR already wrote them, guarded.
}

function hydrateBooleanAttrSlot(
	slot: BooleanAttrSlot,
	el: Element,
	value: unknown,
	cleanups: Disposer[],
): void {
	if (isSignal(value) || typeof value === "function") {
		bindElementEffect(
			el,
			"attribute",
			slot.name,
			() => readValue(value),
			(v) => writeBooleanAttribute(el, slot.name, v),
			cleanups,
		);
	}
}

function hydratePropSlot(
	slot: PropSlot,
	el: Element,
	value: unknown,
	cleanups: Disposer[],
): void {
	const write = propertyWriter(el, slot.name, true);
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

function hydrateEventSlot(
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
	const passes = modifiers && gate(modifiers);
	const click = type === "click";
	// Called as the DOM calls a listener: `this` is the element it is bound to.
	const handler = (event: Event): void => {
		if (passes !== undefined && !passes(event)) return;
		// Where the click is in the element, as orbit's handlers read it.
		if (click) withLocation(event, el);
		Reflect.apply(value, event.currentTarget, [event]);
	};
	el.addEventListener(type, handler);
	cleanups.push(() => el.removeEventListener(type, handler));
}

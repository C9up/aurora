/**
 * What makes a page pick up a change in something it IMPORTS, in dev.
 *
 * Two halves, and neither works alone:
 *
 * 1. {@link newestMtime} — the page's cache-busting token becomes the newest
 *    mtime anywhere under the pages root, not the page file's own. Without
 *    this, editing a layout leaves the page's key unchanged, so Node never
 *    re-imports it and never re-resolves anything it pulls in.
 *
 * 2. {@link registerDevPageHooks} — a resolution hook that stamps each import
 *    under that root with its own mtime. Without this, the re-imported page
 *    resolves its layout to a bare URL that is still in the cache.
 *
 * Both are dev-only. In production a page's sources do not change, and
 * per-request busting would leak: every distinct URL stays resident in the ESM
 * registry for the process lifetime.
 *
 * **Measured 2026-09-19, and re-measured before it was written down.** The
 * whole approach rests on Node keying modules by full URL, query included, and
 * on a registered `resolve` hook being consulted for every specifier. Both hold
 * under plain Node AND under `tsx` — checked at tsx 4.7.0, 4.19.2 and 4.23.13,
 * under `tsx` and `tsx watch`, with pages written as `.js` and as `.ts`, on
 * Node 25. Importing `Page.js?v=1` then `Page.js?v=2` yields two instances in
 * every one of those, and an edited template is visible in the second.
 *
 * That is worth stating because the opposite was believed first, and the belief
 * would have closed the question: "the runner normalises the query away, so
 * nothing here can work" reads as a fact about tsx and sends the next reader to
 * configure a watcher instead. **A hook registration that fails silently is
 * indistinguishable from a runner that ignores hooks** — which is what the
 * `.js`/`.ts` bug below produced, and why it is the first thing to check if
 * reloading ever appears not to work. Re-measuring costs two imports:
 *
 * ```js
 * const a = await import("./mod.js?v=1")
 * const b = await import("./mod.js?v=2")   // a !== b, under every runner tried
 * ```
 *
 * A watcher is still worth having for the server's own sources. It is no longer
 * needed for pages and templates, and watching them costs a full restart where
 * this costs one re-import.
 */

import {
	type Dirent,
	existsSync,
	type FSWatcher,
	readdirSync,
	statSync,
	watch,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * The newest mtime under `root`, or `null` when it cannot be read.
 *
 * **Directories are skipped by name, not by a filter someone has to remember.**
 * `node_modules` and dot-directories are the two that would turn a per-render
 * walk of a page tree into a walk of a dependency tree; everything else under a
 * pages root is a page, a template or something one of them imports.
 *
 * Synchronous on purpose: it runs on a directory of tens of files, and only
 * after something in it changed — see {@link treeStamp}.
 */
export function newestMtime(root: string): number | null {
	let newest: number | null = null;

	const walk = (directory: string, depth: number): void => {
		// A pages root nested twenty deep is a mistake, not a feature; the cap
		// is what keeps a symlink loop from becoming an infinite walk.
		if (depth > 20) return;
		let entries: Dirent[];
		try {
			entries = readdirSync(directory, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
			const full = join(directory, entry.name);
			if (entry.isDirectory()) {
				walk(full, depth + 1);
				continue;
			}
			try {
				const { mtimeMs } = statSync(full);
				if (newest === null || mtimeMs > newest) newest = mtimeMs;
			} catch {
				// Deleted mid-walk: it cannot be the newest thing that still exists.
			}
		}
	};

	walk(root, 0);
	return newest;
}

/** A pages root, and whether it changed since its newest mtime was read. */
interface WatchedTree {
	/** Set by the watcher at every change, cleared when the tree is walked. */
	changed: boolean;
	stamp: number | null;
	/** Undefined when the root cannot be watched: it is walked at every call. */
	watcher: FSWatcher | undefined;
}

const trees = new Map<string, WatchedTree>();

/**
 * The page's cache-busting token: {@link newestMtime} of `root`, walked only
 * when something under it changed since the last walk.
 *
 * Walking at every render was 3.5% of the CPU of a page request in
 * development, to find, almost every time, the same mtime as the render
 * before. A recursive watcher hears every change under the root and marks the
 * tree; the next render walks it once.
 *
 * The token stays the walked mtime, not a counter the watcher bumps, so it is
 * the same number a walk at every render gave: the resolve hook and the tests
 * read it the same way.
 *
 * When the root cannot be watched — it does not exist yet, the platform has no
 * recursive watch, the watcher limit is reached — or the watcher fails later,
 * every call walks, as before. Slower, never stale.
 *
 * A change is seen once its event arrives: a file written and a page requested
 * in the same turn of the event loop gets the token from before the write. A
 * person saving and reloading never comes close.
 */
export function treeStamp(root: string): number | null {
	let tree = trees.get(root);
	if (tree === undefined) {
		tree = watchTree(root);
		trees.set(root, tree);
	}
	if (tree.watcher === undefined) return newestMtime(root);
	if (tree.changed) {
		// Cleared before the walk: an event can only arrive after it, and then
		// it marks the tree again.
		tree.changed = false;
		tree.stamp = newestMtime(root);
	}
	return tree.stamp;
}

function watchTree(root: string): WatchedTree {
	// Changed from the start, so the first call walks — after the watcher is
	// up, so that a change in between is not lost.
	const tree: WatchedTree = { changed: true, stamp: null, watcher: undefined };
	try {
		// Not persistent: a dev server that is done must not be kept alive by it.
		const watcher = watch(root, { recursive: true, persistent: false }, () => {
			tree.changed = true;
		});
		watcher.on("error", () => {
			watcher.close();
			tree.watcher = undefined;
		});
		tree.watcher = watcher;
	} catch {
		// Walked at every call instead.
	}
	return tree;
}

let registered = false;

/**
 * Register the resolution hooks, once per process.
 *
 * **Either extension, because this package is run both ways.** Installed, the
 * hooks are `dist/devPageHooks.js`; from a checkout under a TypeScript runner
 * they are `src/devPageHooks.ts`, and `module.register` resolves the URL it is
 * given literally rather than through that runner's extension mapping. Asking
 * for `.js` alone therefore worked for everybody consuming the package and for
 * nobody working ON it — the failure mode being that page reloading silently
 * stops improving.
 *
 * **A failure is reported, once, rather than swallowed.** The first version of
 * this caught everything and said nothing, so the registration threw
 * `ERR_MODULE_NOT_FOUND` and the only symptom was that templates went on not
 * reloading — which is the bug this file exists to fix, reproduced one level
 * up. Degrading is fine; degrading in silence is what costs an afternoon.
 */
export async function registerDevPageHooks(root: string): Promise<void> {
	if (registered) return;
	registered = true;
	try {
		// Imported here rather than at module scope so production never pays for
		// it: `Pages` only calls this when it is not in production.
		const { register } = await import("node:module");
		if (typeof register !== "function") return;

		const here = new URL(".", import.meta.url);
		const hooks = ["devPageHooks.js", "devPageHooks.ts"]
			.map((name) => new URL(name, here))
			.find((candidate) => existsSync(fileURLToPath(candidate)));
		if (hooks === undefined) {
			console.warn(
				"[aurora] page hooks not found beside devPageReload — a page will still reload when edited, but a template it imports will not",
			);
			return;
		}

		register(hooks, import.meta.url, { data: { root } });
	} catch (error) {
		console.warn(
			`[aurora] could not register the page reload hooks: ${
				error instanceof Error ? error.message : String(error)
			}`,
		);
	}
}

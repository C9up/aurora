/**
 * Is the page shown? Asked without naming the DOM, so `@c9up/aurora/core` can:
 * where there is no document (a phone), it always is.
 */

/** What this needs of a `Document`. */
interface VisiblePage {
	readonly hidden: boolean;
	addEventListener(type: "visibilitychange", listener: () => void): void;
	removeEventListener(type: "visibilitychange", listener: () => void): void;
}

function page(): VisiblePage | undefined {
	const found: unknown = Reflect.get(globalThis, "document");
	return isVisiblePage(found) ? found : undefined;
}

function isVisiblePage(value: unknown): value is VisiblePage {
	return (
		typeof value === "object" &&
		value !== null &&
		"hidden" in value &&
		"addEventListener" in value
	);
}

export function isPageHidden(): boolean {
	return page()?.hidden === true;
}

/** Call `fn` each time the page is hidden or shown; returns what stops it. */
export function onPageVisibility(fn: () => void): () => void {
	const shown = page();
	shown?.addEventListener("visibilitychange", fn);
	return () => shown?.removeEventListener("visibilitychange", fn);
}

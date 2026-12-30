/**
 * Do two answers say the same thing? Plain objects, arrays and dates are
 * compared by content, which is what JSON brings. Anything else (a `Map`, a
 * `Blob`, a class of the app) is compared by identity: calling two of them
 * equal because nothing in them can be read would hide a change.
 */
export function sameData(a: unknown, b: unknown): boolean {
	if (Object.is(a, b)) return true;
	if (typeof a !== "object" || typeof b !== "object") return false;
	if (a === null || b === null) return false;
	if (Array.isArray(a)) {
		return (
			Array.isArray(b) &&
			a.length === b.length &&
			a.every((item, i) => sameData(item, b[i]))
		);
	}
	if (a instanceof Date) {
		return b instanceof Date && Object.is(a.getTime(), b.getTime());
	}
	if (!isPlain(a) || !isPlain(b)) return false;
	const keys = Object.keys(a);
	return (
		keys.length === Object.keys(b).length &&
		keys.every((key) => Object.hasOwn(b, key) && sameData(a[key], b[key]))
	);
}

function isPlain(value: object): value is Record<string, unknown> {
	const proto: unknown = Object.getPrototypeOf(value);
	return proto === Object.prototype || proto === null;
}

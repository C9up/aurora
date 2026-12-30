/**
 * Was this page served in development? Its bootstrap says so with
 * `__AURORA_DEV__`: a browser has no environment to read. False on a server.
 *
 * Host-free: `onCleanup` reads it on a phone too.
 */
export function isDevelopmentPage(): boolean {
	return Reflect.get(globalThis, "__AURORA_DEV__") === true;
}

// ─── Client surface (node-free — safe to bundle for the browser) ──────
//
// Server-only exports (AuroraManager, Pages, renderPage, serveAssets) that pull
// node:fs / node:path / node:url live in `@c9up/aurora/server`. Keeping them off
// this barrel is what lets a browser bundle import the client primitives without
// the bundler dragging Node built-ins through the import graph.
//
// `./augmentations.js` is NOT loaded here either, and for a related reason: it
// augments ream's HttpContext and ContainerBindings, so it names `@c9up/ream`
// and drags ream's whole source into any program that imports this barrel. A
// component library that only wants `component`/`html` was compiling ream's
// decorated console commands under its own tsconfig, which does not enable
// decorators — a build failure, in a package that never mentions ream. The
// augmentations load from `@c9up/aurora/server` and `@c9up/aurora/provider`,
// which is where every type they describe is reachable from anyway.

export type {
	CookieCodec,
	CookieOptions,
	PersistedSignalOptions,
	ShareData,
	StorageArea,
	WebStorageOptions,
	WindowSize,
} from "./browser.js";
export {
	back,
	booleanCookie,
	clipboard,
	cookie,
	cookieSignal,
	cookieState,
	forward,
	getCookieStore,
	hash,
	jsonCookie,
	mediaQuery,
	navigate,
	online,
	persistedSignal,
	prefersDark,
	queryParam,
	redirect,
	reload,
	replace,
	session,
	setCookieStore,
	share,
	storage,
	visibility,
	WebStorage,
	windowSize,
} from "./browser.js";
export {
	type ClassValue,
	clsx,
	cn,
	extendTheme,
	type ThemeScale,
	twMerge,
} from "./cn.js";
export type { Command } from "./command.js";
export { command } from "./command.js";
export {
	type Context,
	component,
	createContext,
	inject,
	onMount,
	onUnmount,
	provide,
} from "./component.js";
export {
	type Each,
	type EachItems,
	type EachOptions,
	each,
	isEach,
	type LazyOptions,
} from "./each.js";

// Not `export * as errors from`: React Native's Babel preset (what Metro runs
// over node_modules) does not transform an export namespace, and the bundle fails.
import * as errors from "./errors.js";

export { errorMessage, fieldErrors } from "./failure.js";
export { saveFile } from "./files.js";
export type {
	FieldErrors,
	Form,
	FormField,
	FormOptions,
	FormSchema,
	FormValidate,
} from "./form.js";
export { form } from "./form.js";
export { type HotkeyOptions, hotkey } from "./hotkey.js";
export { html, isTemplateResult } from "./html.js";
export type {
	HttpBlobOptions,
	HttpClientOptions,
	HttpDownloadOptions,
	HttpRequestOptions,
	HttpResult,
	HttpUploadOptions,
	ReceivedFile,
	Upload,
} from "./http.js";
export {
	HttpClient,
	http,
	isAbortError,
	isHttpError,
} from "./http.js";
export { type HydrateOptions, hydrate } from "./hydrate.js";
export {
	type HydrationDetail,
	type HydrationState,
	hydrationErrors,
	hydrationState,
	whenHydrated,
} from "./hydrationSignal.js";
export { byId, resetIds, uid, withIdScope } from "./id.js";
export {
	type LiveComponentDefinition,
	type LiveSession,
	mountLiveSession,
	type SlotPatch,
} from "./live.js";
export {
	connectPatches,
	type LiveStore,
	liveStore,
	type RelayBroadcaster,
} from "./liveBroadcast.js";
export {
	buildLiveTransport,
	DEFAULT_LIVE_KEEP_ALIVE_MS,
	type LiveClientOptions,
	type LiveClientTransport,
	type LiveHttpPoster,
	liveClient,
	type RelaySubscribeClient,
} from "./liveClient.js";
export {
	createLiveRegistry,
	type LiveRegistry,
	type LiveRegistryOptions,
	type LiveSessionHandle,
} from "./liveRegistry.js";
export {
	authorizeLiveChannel,
	createLiveRouter,
	type IdentifyLiveCaller,
	type LiveEventOutcome,
	type LiveMount,
	type LiveRouter,
} from "./liveRouter.js";
export {
	DEFAULT_LIVE_EVENT_PATH,
	type LiveEventBody,
	type LiveHttpContext,
	type LiveHttpRouter,
	type LiveKeepAliveBody,
	type WireLiveEventsOptions,
	wireLiveEvents,
} from "./liveServer.js";
/** Motion values: animated numbers bound with `motion=${…}` and `scroll-y=${…}`, on every host. */
export {
	type MotionDriver,
	MotionModel,
	MotionNode,
	type MotionStyle,
	type MotionTrack,
	MotionValue,
	motionDriver,
	readMotionStyle,
	type SpringOptions,
	setMotionDriver,
	type TimingOptions,
} from "./motion.js";
export {
	type EventNameOf,
	type EventOf,
	type EventsOf,
	on,
	type TargetSource,
} from "./on.js";
/** With `visits` on: run code when a visit leaves the page (the document stays). */
export { onPageLeave } from "./pageLifecycle.js";
export {
	batch,
	effect,
	isSignal,
	memo,
	onCleanup,
	type ReadSignal,
	type Signal,
	signal,
	untrack,
} from "./reactive.js";
export { type Ref, ref } from "./ref.js";
export { type Disposer, render } from "./render.js";
export {
	countRerenders,
	type RerenderCounter,
	type RerenderEvent,
	type RerenderKind,
	type RerenderOptions,
} from "./rerenders.js";
export {
	type LoadContext,
	type Paused,
	type Resource,
	type ResourceOptions,
	resource,
} from "./resource.js";
export {
	type AuroraHttpContext,
	type AuroraResponse,
	type AuroraRouteConfig,
	auroraRoute,
} from "./route.js";
export { renderToString } from "./ssr.js";
/** Style objects: `style=${{ opacity, height… }}`, each value bound to the phase it touches. */
export {
	checkStyleValue,
	isMotionKey,
	isStyleObject,
	readStyleObject,
	STYLE_PHASES,
	type StyleBinding,
	type StyleEntry,
	type StyleKey,
	type StylePhase,
} from "./style.js";
export { type Debounced, debounce, interval, timeout } from "./timers.js";
export type { TemplateResult } from "./types.js";
export type { UploadFields, UploadValue } from "./upload.js";
export { getRouteManifest, setRouteManifest, urlFor } from "./url.js";
export { errors };

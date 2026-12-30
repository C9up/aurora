/**
 * `renderPage` — server-side helper that turns a page name + props into
 * a full HTML document, ready to ship from a route handler.
 *
 * The output carries everything the browser needs to hydrate against
 * the SSR markup with zero app-side scripting:
 *
 *   <head>
 *     ...
 *     <script type="importmap">
 *       { "imports": { "@c9up/aurora": "/__assets/aurora/index.js" } }
 *     </script>
 *   </head>
 *   <body>
 *     <script type="application/json" data-aurora-page>{…}</script>
 *     <div id="aurora-root">…SSR markup…</div>
 *     <script type="module">
 *       import { hydrate } from '@c9up/aurora'
 *       import Page from '/__assets/pages/ProjectPage.js'
 *       const data = JSON.parse(document.querySelector('script[data-aurora-page][type="application/json"]').textContent)
 *       hydrate(document.getElementById(data.rootId), () => Page(data.props))
 *     </script>
 *   </body>
 *
 * The data comes first in the body, before anything the page renders, and is
 * read by a selector only a JSON script matches — see `pageData.ts`.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { setCookieStoreReader } from "../browser.js";
import { runsInDevelopment } from "../devMode.js";
import { E_AURORA_ILLEGAL_ROOT_TAG, E_AURORA_VISIT_PROPS } from "../errors.js";
import { createIdCounter, setIdCounterReader } from "../id.js";
import type { Pages } from "../Pages.js";
import { PAGE_DATA_ATTRIBUTE, PAGE_DATA_SELECTOR } from "../pageData.js";
import { renderToString } from "../ssr.js";
import { setRouteManifestReader, setRouteUseRecorder } from "../url.js";
import {
	VISIT_FRAMEWORK,
	type VisitPage,
	type VisitProtocol,
} from "./visits.js";

/**
 * Structural slice of the host framework's response. Same shape
 * `auroraRoute()` uses — keeps aurora free of a `@c9up/ream` import.
 */
export interface RenderResponse {
	status(code: number): RenderResponse;
	header(name: string, value: string): RenderResponse;
	send(body: string): void;
	/**
	 * Per-request CSP nonce, when a security layer set one.
	 *
	 * `@c9up/blackhole` seeds it on the response (the AdonisJS idiom,
	 * `response.nonce`) whenever the policy uses `@nonce`. Optional, and read
	 * structurally: aurora stays free of any dependency on it, and a host that
	 * sets no policy renders exactly as before.
	 */
	nonce?: string;
}
export interface RenderHttpContext {
	request: unknown;
	response: RenderResponse;
	/**
	 * Per-request bag; blackhole seeds `cspNonce` here and reads `trustedHtml`
	 * back (ream's `ctx.store` is a Map).
	 */
	store?: {
		get(key: string): unknown;
		set?(key: string, value: unknown): unknown;
	};
}

export interface RenderPageOptions {
	/**
	 * CSP nonce for the inline scripts this page emits.
	 *
	 * Normally left unset: it is read from `response.nonce` (what blackhole
	 * seeds) or from the request store. Pass it only when the security layer
	 * puts it somewhere else. It must be the SAME nonce the policy header
	 * names, otherwise the browser blocks the scripts anyway.
	 */
	nonce?: string;
	/**
	 * Importmap entries injected into `<head>`. Defaults to mapping
	 * `@c9up/aurora` to `/__assets/aurora/index.js`. Override to point
	 * at a different mount or to add app-side aliases.
	 */
	importmap?: Record<string, string>;
	/**
	 * Extra markup spliced into `<head>` after the importmap. Use to
	 * inject `<title>`, meta tags, stylesheets.
	 *
	 * ⚠️ Injected RAW / unescaped — it IS `<head>` markup, so it cannot be
	 * HTML-escaped. Pass ONLY trusted, server-authored strings; NEVER
	 * interpolate request/user input into it (that is an HTML-injection
	 * sink). Build any dynamic head content through an escaping helper
	 * upstream before handing it here.
	 */
	headExtra?: string;
	/**
	 * The page's structured data, as JSON-LD — a schema.org node, a list, or a
	 * `{ "@context", "@graph" }` document (what `@c9up/ephemeris` builds, or
	 * any plain object). Written in `<head>` as one
	 * `<script type="application/ld+json">` with the request's nonce, escaped
	 * so no value can end it. Prefer it to building the tag into `headExtra`,
	 * which is written raw.
	 */
	jsonLd?: object | readonly object[];
	/**
	 * Outer language tag on the `<html>` element. Defaults to `en`.
	 */
	lang?: string;
	/**
	 * Mount root id for the SSR + hydrated tree. Defaults to
	 * `aurora-root`. Matches the id the client-side hydrate script
	 * targets.
	 */
	rootId?: string;
	/**
	 * Root element tag for the SSR + hydrated tree. Defaults to `div`.
	 * Mirrors Inertia's root tag customization (`@inertia({ as: ... })`) while
	 * keeping aurora independent from a template engine.
	 */
	rootTag?: string;
	/**
	 * Optional class attribute on the root element. Mirrors
	 * `@inertia({ class: ... })`.
	 */
	rootClass?: string;
	/**
	 * Shared props merged into every page render before invoking the page factory.
	 * Use this for global data such as user, flash and validation errors. A
	 * function receives the current HTTP context and may be async, matching
	 * Adonis/Inertia's request middleware `share()` model.
	 */
	shared?: SharedProps | SharedPropsResolver;
	/**
	 * Asset/version marker serialized with the page payload. Apps can use this to
	 * detect stale client state when their frontend build changes.
	 */
	assetsVersion?: string;
	/**
	 * Named-route manifest (`name → path-pattern`) for the isomorphic
	 * `urlFor()` helper — build it with Ream's `router.namedManifest()`. It is
	 * installed server-side before the page renders AND serialized into the page
	 * so the hydrate bootstrap re-installs it, making `urlFor` work identically
	 * in SSR and the browser. Omit if the app doesn't use `urlFor`.
	 */
	routes?: Record<string, string>;
	/**
	 * Which of `routes` the page carries to the browser. The manifest in the
	 * page is public — every visitor reads it — so an app that passes
	 * `router.namedManifest()` hands an anonymous visitor of `/login` the map of
	 * its admin and internal endpoints. Server-side rendering still resolves
	 * against all of `routes`; only the serialized copy is filtered.
	 *
	 * `{ only, except }` take route names, with `*` matching any run of
	 * characters (`'auth.*'`); a predicate gets each name and pattern. Unset,
	 * every route is serialized. In development a route the page resolved on the
	 * server but filtered out of the client is warned about: a `urlFor` of it
	 * during hydration would throw.
	 */
	clientRoutes?: ClientRoutesFilter;
	/**
	 * Allowlist of cookie names to seed into the SSR cookie store so a page can
	 * read them during render via aurora's `cookieSignal` / `cookie.get` — the
	 * server then renders the SAME UI state the browser will (no hydration flash
	 * of the default, e.g. a sidebar animating open→collapsed on every load).
	 *
	 * Only the NAMED cookies are read (from `ctx.request`); they are NOT
	 * serialized into the page — the browser reads them from `document.cookie`.
	 * NEVER list a session / signed / encrypted / `httpOnly` cookie here: those
	 * must stay server-only. Use plain, JS-readable cookies for UI state.
	 */
	cookies?: string[];
	/**
	 * The page's `<title>`. With visits on it travels with the page object, so
	 * the title follows a visit as it follows a full load.
	 */
	title?: string;
	/**
	 * @internal photon's protocol, when `visits` is on in config/aurora.ts:
	 * the manager loads it and hands it here.
	 */
	visits?: VisitProtocol;
}

/** See {@link RenderPageOptions.clientRoutes}. */
export type ClientRoutesFilter =
	| { only?: readonly string[]; except?: readonly string[] }
	| ((name: string, pattern: string) => boolean);

/** A route-name pattern, `*` matching any run of characters. */
function routeNameMatcher(
	patterns: readonly string[],
): (name: string) => boolean {
	const expressions = patterns.map(
		(pattern) =>
			new RegExp(
				`^${pattern
					.split("*")
					.map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
					.join(".*")}$`,
			),
	);
	return (name) => expressions.some((expression) => expression.test(name));
}

/** The part of `routes` the page carries to the browser. */
function filterClientRoutes(
	routes: Record<string, string>,
	filter: ClientRoutesFilter | undefined,
): Record<string, string> {
	if (filter === undefined) return routes;
	let keep: (name: string, pattern: string) => boolean;
	if (typeof filter === "function") {
		keep = filter;
	} else {
		const only =
			filter.only === undefined ? undefined : routeNameMatcher(filter.only);
		const except = routeNameMatcher(filter.except ?? []);
		keep = (name) => (only === undefined || only(name)) && !except(name);
	}
	const kept: Record<string, string> = {};
	for (const [name, pattern] of Object.entries(routes)) {
		if (keep(name, pattern)) kept[name] = pattern;
	}
	return kept;
}

export type SharedProps = Record<string, unknown>;
export type SharedPropsResolver = (
	ctx: RenderHttpContext,
) => SharedProps | Promise<SharedProps>;

/** A request that can read a cookie by name — the structural slice we need. */
/**
 * The slice of a host request this needs: reading a cookie the browser wrote.
 *
 * `plainCookie` is the one to use. These cookies are written client-side
 * through `document.cookie`, so they carry no signature; a host whose
 * `cookie()` verifies one (as Ream's does) returns nothing for them, and the
 * seed silently empties — which is the flash this exists to prevent.
 *
 * `cookie` is accepted as a fallback so a host that only offers that spelling
 * still seeds, rather than rendering default state and saying nothing.
 */
interface CookieReadableRequest {
	plainCookie?<T = string>(
		name: string,
		defaultValue?: T,
		options?: { encoded?: boolean },
	): T | null;
	cookie?(name: string): string | null;
}

interface RenderScope {
	/**
	 * This render's id counter.
	 *
	 * Per request, not per process: `resetIds()` followed by an await is a
	 * race between two responses, and the losing one ships markup whose ids
	 * the browser will never find.
	 */
	ids: ReturnType<typeof createIdCounter>;
	cookies: Record<string, string>;
	routes: Record<string, string>;
	/** The route names this render resolved with `urlFor`. */
	usedRoutes: Set<string>;
}

const renderScope = new AsyncLocalStorage<RenderScope>();

setCookieStoreReader(() => renderScope.getStore()?.cookies);
setRouteManifestReader(() => renderScope.getStore()?.routes);
setRouteUseRecorder(() => renderScope.getStore()?.usedRoutes);
setIdCounterReader(() => renderScope.getStore()?.ids);

function isCookieReadable(request: unknown): request is CookieReadableRequest {
	if (typeof request !== "object" || request === null) return false;
	return (
		typeof Reflect.get(request, "plainCookie") === "function" ||
		typeof Reflect.get(request, "cookie") === "function"
	);
}

/**
 * Read the allowlisted cookies off the request into a `name → value` seed,
 * keyed by the plain name `cookie.get` asks for.
 *
 * `cookie.set` writes the name through `encodeURIComponent`, so the browser
 * sends `nebula%3Asidebar` for `nebula:sidebar`, and the host decodes values
 * but not names: the encoded name is read when the plain one is absent. The
 * value is taken as the host hands it, already decoded; decoding it again
 * would turn a `%25` the value holds into a `%`.
 */
function readRequestCookies(
	request: unknown,
	names: string[],
): Record<string, string> {
	if (!isCookieReadable(request)) return {};
	const seed: Record<string, string> = {};
	// Unsigned first; `cookie()` only when the host offers nothing else.
	const read = request.plainCookie
		? (name: string) =>
				request.plainCookie?.<string>(name, undefined, { encoded: false })
		: (name: string) => request.cookie?.(name);
	for (const name of names) {
		const encoded = encodeURIComponent(name);
		const value = read(name) ?? (encoded === name ? undefined : read(encoded));
		if (value !== null && value !== undefined) seed[name] = value;
	}
	return seed;
}

export async function renderPage<P>(
	ctx: RenderHttpContext,
	pages: Pages,
	name: string,
	props: P,
	options: RenderPageOptions = {},
): Promise<void> {
	const scope: RenderScope = {
		// One counter per render, created before the scope is entered: every
		// `uid()` below, however many awaits deep, lands in this one.
		//
		// Namespaced under the root element's id, which is the same string the
		// hydrate bootstrap reads back off the container — so the two passes agree
		// without anything extra in the payload, and a second root on the page
		// cannot mint the ids this one is using.
		ids: createIdCounter(rootIdOf(options)),
		cookies: options.cookies
			? readRequestCookies(ctx.request, options.cookies)
			: {},
		routes: options.routes ?? {},
		usedRoutes: new Set(),
	};

	return renderScope.run(scope, () =>
		renderPageInScope(ctx, pages, name, props, options, scope.usedRoutes),
	);
}

/**
 * The mount root's element id. Read in two places — the id namespace is built
 * from it before the render scope is entered, and the markup and bootstrap are
 * written inside it — so the default lives here rather than twice.
 */
function rootIdOf(options: RenderPageOptions): string {
	return options.rootId ?? "aurora-root";
}

async function renderPageInScope<P>(
	ctx: RenderHttpContext,
	pages: Pages,
	name: string,
	props: P,
	options: RenderPageOptions,
	usedRoutes: ReadonlySet<string>,
): Promise<void> {
	const factory = await pages.resolve(name);
	const shared = await resolveSharedProps(ctx, options.shared);
	// The factory must be invoked the SAME way client-side for hydrate
	// to find matching slots — `Page(props)` is the contract — and with the
	// SAME data. The client hydrates from the props' JSON, so the server renders
	// from that JSON too: handing it the live objects let a `Date` render here
	// and throw at hydration (`"1970-…".getUTCFullYear()`), and let a value the
	// model's `toJSON()` hides (a password hash) reach the HTML although it never
	// reaches the payload. Serialized once, used for both.
	const merged = mergeProps(shared, props);
	let wireProps: unknown;
	let page: VisitPage | undefined;
	const visits = options.visits;
	if (visits === undefined) {
		wireProps = JSON.parse(JSON.stringify(merged) ?? "null");
	} else {
		// With visits on, photon builds the page object — props resolved as a
		// first load or a partial reload asks (deferred ones left for later),
		// through JSON — and the server renders from those very props.
		const record = merged === undefined ? {} : merged;
		if (!isObjectRecord(record)) {
			throw new E_AURORA_VISIT_PROPS([
				name,
				Array.isArray(record) ? "an array" : typeof record,
			]);
		}
		const info = visits.readRequestInfo(ctx);
		const version = options.assetsVersion ?? "";
		// A visit from a client on an older build gets no page: the request's
		// middleware answers it 409, and the client loads the document again.
		// Rendering it anyway wrote a body the 409 then had to replace.
		if (visits.shouldReloadForAssetVersion(info, version)) return;
		const built = await visits.buildPageObject(name, record, {
			url: visits.readRequestUrl(ctx),
			version,
			framework: VISIT_FRAMEWORK,
			...(info.isPhotonRequest ? { partial: info.partial } : {}),
			sharedKeys: Object.keys(shared),
		});
		visits.reportRescued(built.rescuedErrors, undefined);
		page =
			options.title === undefined
				? built.page
				: { ...built.page, meta: { title: options.title } };
		if (info.isPhotonRequest) {
			// A visit: the page object alone. Nothing renders here — the client
			// renders it — and a partial reload never runs the page at all.
			ctx.response.header("content-type", "application/json; charset=utf-8");
			ctx.response.header("x-photon", "true");
			ctx.response.send(JSON.stringify(page));
			return;
		}
		wireProps = page.props;
	}
	const tree = await factory(wireProps);
	const body = renderToString(tree);

	const importmap = {
		"@c9up/aurora": "/__assets/aurora/index.js",
		...options.importmap,
	};
	const rootId = rootIdOf(options);
	const rootTag = normalizeRootTag(options.rootTag ?? "div");
	const rootClass = options.rootClass;
	const lang = options.lang ?? "en";
	const pageUrl = pages.urlFor(name);
	const routes = filterClientRoutes(options.routes ?? {}, options.clientRoutes);
	if (runsInDevelopment()) {
		for (const used of usedRoutes) {
			if (Object.hasOwn(routes, used)) continue;
			console.warn(
				`[aurora] page "${name}" resolved route "${used}" on the server, but clientRoutes leaves it out of the page — urlFor("${used}") will throw once it hydrates. Add it to clientRoutes, or resolve it into a prop.`,
			);
		}
	}

	// A CSP that names a nonce blocks every inline script that lacks it, and the
	// page then renders but never hydrates — the HTML is byte-identical, so only
	// a real browser shows the failure. Reading it here is what lets a default
	// policy stay strict instead of being turned off.
	const nonce = resolveNonce(ctx, options.nonce);
	const nonceAttr = nonce === undefined ? "" : ` nonce="${escapeAttr(nonce)}"`;

	const doc = `<!doctype html>
<html lang="${escapeAttr(lang)}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<script${nonceAttr} type="importmap">${escapeJsonForScript({ imports: importmap })}</script>
${options.title === undefined ? "" : `<title>${escapeAttr(options.title)}</title>\n`}${options.jsonLd === undefined ? "" : `<script${nonceAttr} type="application/ld+json">${escapeJsonForScript(options.jsonLd)}</script>\n`}${options.headExtra ?? ""}
</head>
<body>
${page === undefined ? pageDataScript(nonceAttr, { name, props: wireProps, url: pageUrl, rootId, routes, version: options.assetsVersion ?? null }) : visitData(nonceAttr, page, { name, url: pageUrl, rootId, routes, modules: pages.urlPattern() })}
<${rootTag}${rootAttrs(rootId, rootClass)}>${body}</${rootTag}>
${page === undefined ? hydrateBootstrap(nonceAttr, pageUrl) : visitBootstrap(nonceAttr)}
</body>
</html>`;

	ctx.response.header("content-type", "text/html; charset=utf-8");
	// The application's own page: blackhole's `xss` pass, which cleans every
	// text/html body it is not told about, leaves it alone. aurora escapes every
	// interpolation, and the bootstrap script is its own.
	ctx.store?.set?.("trustedHtml", true);
	ctx.response.send(doc);
}

/** The page data, written before the root: nothing the page renders precedes it. */
function pageDataScript(nonceAttr: string, data: unknown): string {
	return `<script${nonceAttr} type="application/json" ${PAGE_DATA_ATTRIBUTE}>${escapeJsonForScript(data)}</script>`;
}

/** Tells the browser to give its development warnings. Nothing in production. */
function developmentFlag(): string {
	return runsInDevelopment() ? "globalThis.__AURORA_DEV__ = true\n" : "";
}

/**
 * The bootstrap that hydrates the page, then leaves it be. The root is found by
 * its id, which only the page data names; it is the first element with it, since
 * it holds the whole rendered body.
 */
function hydrateBootstrap(nonceAttr: string, url: string): string {
	return `<script${nonceAttr} type="module">
import { hydrate, setRouteManifest } from '@c9up/aurora'
import Page from ${JSON.stringify(url)}
${developmentFlag()}const data = JSON.parse(document.querySelector(${JSON.stringify(PAGE_DATA_SELECTOR)}).textContent)
setRouteManifest(data.routes ?? {})
hydrate(document.getElementById(data.rootId), () => Page(data.props))
</script>`;
}

/**
 * With visits on: photon's page object (what its client router boots from) and
 * aurora's own data beside it — the root, the client routes, where a page's
 * module is (`{name}` stands for the page). Both before the root, so no element
 * the page renders comes first in the document.
 */
function visitData(
	nonceAttr: string,
	page: VisitPage,
	data: {
		name: string;
		url: string;
		rootId: string;
		routes: Record<string, string>;
		modules: string;
	},
): string {
	return `<script${nonceAttr} id="photon-data" type="application/json">${escapeJsonForScript(page)}</script>
${pageDataScript(nonceAttr, data)}`;
}

/** The bootstrap that hydrates this page and hands the next ones to photon's router. */
function visitBootstrap(nonceAttr: string): string {
	return `<script${nonceAttr} type="module">
import { bootVisits } from '@c9up/aurora/visits'
${developmentFlag()}bootVisits()
</script>`;
}

/**
 * The nonce to stamp on inline scripts, or `undefined` when there is none.
 *
 * Explicit option first, then `response.nonce` (what AdonisJS exposes and what
 * blackhole seeds), then the `cspNonce` a middleware may have left in the
 * per-request store. Never generated here: a nonce aurora invented would not
 * appear in the policy header, so it would block the page rather than unblock
 * it.
 */
function resolveNonce(
	ctx: RenderHttpContext,
	explicit?: string,
): string | undefined {
	if (typeof explicit === "string" && explicit.length > 0) return explicit;
	const fromResponse = ctx.response.nonce;
	if (typeof fromResponse === "string" && fromResponse.length > 0)
		return fromResponse;
	const fromStore = ctx.store?.get("cspNonce");
	if (typeof fromStore === "string" && fromStore.length > 0) return fromStore;
	return undefined;
}

async function resolveSharedProps(
	ctx: RenderHttpContext,
	shared: RenderPageOptions["shared"],
): Promise<SharedProps> {
	if (!shared) return {};
	return typeof shared === "function" ? shared(ctx) : shared;
}

function mergeProps<P>(shared: SharedProps, props: P): P | SharedProps {
	if (Object.keys(shared).length === 0) return props;
	if (isPlainRecord(props)) return { ...shared, ...props };
	return { ...shared, page: props };
}

/** An object whose own keys become the page object's props (a model's `toJSON()` applies). */
function isObjectRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return (
		typeof value === "object" &&
		value !== null &&
		!Array.isArray(value) &&
		Object.getPrototypeOf(value) === Object.prototype
	);
}

function normalizeRootTag(tag: string): string {
	if (/^[a-z][a-z0-9-]*$/i.test(tag)) return tag.toLowerCase();
	throw new E_AURORA_ILLEGAL_ROOT_TAG([tag]);
}

function rootAttrs(id: string, className: string | undefined): string {
	const attrs = [`id="${escapeAttr(id)}"`];
	if (className) attrs.push(`class="${escapeAttr(className)}"`);
	return ` ${attrs.join(" ")}`;
}

function escapeAttr(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/"/g, "&quot;")
		.replace(/</g, "&lt;");
}

/**
 * Escape a JSON payload for safe embedding inside a `<script>` block.
 *
 * The HTML parser ends the script on `</script>` and reinterprets `<!--` /
 * `-->` as comment markers, whatever the JSON quoting says — so those
 * characters must not survive literally. They are escaped as \uXXXX, which is
 * valid JSON: a backslash escape like `\!` or `\>` is NOT, and made
 * `JSON.parse` throw on the client the moment a prop contained a comment
 * marker, taking the whole page's hydration with it.
 */
function escapeJsonForScript(value: unknown): string {
	return JSON.stringify(value).replace(/[<>&\u2028\u2029]/g, (c) => {
		switch (c) {
			case "<":
				return "\\u003c";
			case ">":
				return "\\u003e";
			case "&":
				return "\\u0026";
			// Line separators are valid in JSON strings but terminate a JS line,
			// so a script block carrying them raw is a syntax error.
			case "\u2028":
				return "\\u2028";
			default:
				return "\\u2029";
		}
	});
}

// ─── Server-only surface (imports node:fs / node:path / node:url) ─────
//
// Kept OUT of the package's main barrel (`@c9up/aurora`) so a browser bundle
// importing client primitives (component/html/hydrate/render) never pulls the
// Node built-ins through the import graph. Server code imports from
// `@c9up/aurora/server`; the client `.` entry stays node-free.
//
// The ream augmentations (`ctx.aurora`, the `aurora` container binding) load
// here rather than from the client barrel: everything they describe is
// server-side, and naming `@c9up/ream` from the browser entry pulled ream's
// source into every consumer's program — including ones that never use it.
import "./augmentations.js";

export {
	AuroraManager,
	type AuroraManagerConfig,
	defineConfig,
} from "./AuroraManager.js";

// Not `export * as errors from`: React Native's Babel preset (what Metro runs
// over node_modules) does not transform an export namespace, and the bundle fails.
import * as errors from "./errors.js";

export {
	type AuroraRequestRenderer,
	auroraContext,
} from "./middleware.js";
export {
	type PageFactory,
	Pages,
	type PagesConfig,
	/** @internal classification seam, asserted by the tests */
	pageImportError,
} from "./Pages.js";
export {
	type ClientRoutesFilter,
	type RenderHttpContext,
	type RenderPageOptions,
	type RenderResponse,
	renderPage,
	type SharedProps,
	type SharedPropsResolver,
} from "./server/renderPage.js";
export {
	type AssetsHttpContext,
	type AssetsRequest,
	type AssetsResponse,
	packageAssetDir,
	type ServeAssetsOptions,
	serveAssets,
} from "./server/serveAssets.js";
export { errors };

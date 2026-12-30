import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import { AuroraManager } from "../../src/AuroraManager.js";
import { booleanCookie, cookieState, html, urlFor } from "../../src/index.js";
import type { RenderHttpContext, RenderResponse } from "../../src/server.js";
import { Pages, renderPage } from "../../src/server.js";

const FIXTURES = resolve(
	dirname(fileURLToPath(import.meta.url)),
	"../fixtures/pages",
);
const SRC = resolve(dirname(fileURLToPath(import.meta.url)), "../../src");

/**
 * Every bare specifier the browser loads at run time from `entries`, following
 * their relative imports. Type-only imports are erased by tsc and left out.
 */
function browserBareImports(entries: readonly string[]): Set<string> {
	const bare = new Set<string>();
	const seen = new Set<string>();
	const queue = entries.map((entry) => resolve(SRC, entry));
	const statement =
		/^(?:import|export)(?!\s+type\b)(?:[^;"']*?\bfrom)?\s*["']([^"']+)["']/gm;
	for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
		if (seen.has(file)) continue;
		seen.add(file);
		const source = readFileSync(file, "utf8");
		for (const [, specifier] of source.matchAll(statement)) {
			if (specifier === undefined) continue;
			if (specifier.startsWith(".")) {
				queue.push(resolve(dirname(file), specifier.replace(/\.js$/, ".ts")));
			} else if (!specifier.startsWith("node:")) {
				bare.add(specifier);
			}
		}
	}
	return bare;
}

function makeCtx(): {
	ctx: RenderHttpContext;
	getBody: () => string;
	getHeader: (name: string) => string | undefined;
	getStatus: () => number;
} {
	let body = "";
	const headers = new Map<string, string>();
	let statusCode = 200;
	const response: RenderResponse = {
		status(code: number) {
			statusCode = code;
			return response;
		},
		header(name: string, value: string) {
			headers.set(name.toLowerCase(), value);
			return response;
		},
		send(out: string) {
			body = out;
		},
	};
	const ctx: RenderHttpContext = {
		request: {},
		response,
	};
	return {
		ctx,
		getBody: () => body,
		getHeader: (name) => headers.get(name.toLowerCase()),
		// Recorded but unreachable before, so no test could assert the status
		// a render answers with.
		getStatus: () => statusCode,
	};
}

describe("aurora > renderPage", () => {
	it("returns a full HTML document with SSR body + hydration plumbing", async () => {
		const pages = new Pages({ root: FIXTURES });
		const { ctx, getBody, getHeader, getStatus } = makeCtx();
		await renderPage(ctx, pages, "Hello", { name: "World" });

		expect(getStatus()).toBe(200);
		const out = getBody();

		expect(getHeader("content-type")).toMatch(/text\/html/);
		expect(out).toMatch(/<!doctype html>/i);
		// SSR body was injected inside the aurora-root div.
		expect(out).toContain(
			'<div id="aurora-root"><p data-name="World">Hello, <!--$-->World<!--/$-->!</p></div>',
		);
		// Importmap maps @c9up/aurora to the default mount.
		expect(out).toContain('<script type="importmap">');
		expect(out).toContain('"@c9up/aurora":"/__assets/aurora/index.js"');
		// Bootstrap blob carries the props for the client.
		expect(out).toContain('<script type="application/json" data-aurora-page>');
		expect(out).toContain('"name":"Hello"');
		expect(out).toContain('"props":{"name":"World"}');
		// Hydration script imports aurora + the page and calls hydrate.
		expect(out).toContain(
			"import { hydrate, setRouteManifest } from '@c9up/aurora'",
		);
		expect(out).toContain('import Page from "/__assets/pages/Hello.js"');
		expect(out).toContain(
			"hydrate(document.getElementById(data.rootId), () => Page(data.props))",
		);
		// No routes passed → an empty manifest is still wired (no urlFor use).
		expect(out).toContain('"routes":{}');
	});

	it("injects the named-route manifest for the isomorphic urlFor()", async () => {
		const pages = new Pages({ root: FIXTURES });
		const { ctx, getBody } = makeCtx();
		await renderPage(
			ctx,
			pages,
			"Hello",
			{ name: "World" },
			{ routes: { "users.show": "/users/:id", "auth.login": "/login" } },
		);
		const out = getBody();
		// Manifest serialized into the page-data blob…
		expect(out).toContain('"users.show":"/users/:id"');
		expect(out).toContain('"auth.login":"/login"');
		// …and the bootstrap re-installs it before hydrating.
		expect(out).toContain("setRouteManifest(data.routes ?? {})");
	});

	it("tells the browser about development, and says nothing in production", async () => {
		const bodyIn = async (env: string) => {
			vi.stubEnv("REAM_DEV", "");
			vi.stubEnv("NODE_ENV", env);
			try {
				const { ctx, getBody } = makeCtx();
				await renderPage(ctx, new Pages({ root: FIXTURES }), "Hello", {
					name: "World",
				});
				return getBody();
			} finally {
				vi.unstubAllEnvs();
			}
		};
		expect(await bodyIn("development")).toContain("__AURORA_DEV__ = true");
		expect(await bodyIn("production")).not.toContain("__AURORA_DEV__");
	});

	it("AuroraManager.render points the importmap + page URL at the configured assetsPrefix", async () => {
		const manager = new AuroraManager({
			pages: { root: FIXTURES },
			assetsPrefix: "/assets",
		});
		const { ctx, getBody } = makeCtx();
		await manager.render(ctx, "Hello", { name: "World" });
		const out = getBody();
		expect(out).toContain('"@c9up/aurora":"/assets/aurora/index.js"');
		expect(out).toContain('import Page from "/assets/pages/Hello.js"');
	});

	it("auto-wires @c9up/comet into the importmap + asset path when comet is installed", async () => {
		const manager = new AuroraManager({ pages: { root: FIXTURES } });
		// comet is a (dev) dependency in this workspace, so it resolves.
		const comet = manager.browserPackages.find(
			(pkg) => pkg.specifier === "@c9up/comet",
		);
		if (comet === undefined) throw new Error("comet did not resolve");
		expect(manager.cometAssetPath).toBe("/__assets/comet");
		expect(manager.browserPackageHandlers(comet).dist).toBeTypeOf("function");
		const { ctx, getBody } = makeCtx();
		await manager.render(ctx, "Hello", { name: "World" });
		// The RPC client's bare `import '@c9up/comet'` resolves with zero app
		// wiring. The entry points INTO dist — uniform with every other served
		// package, so a wasm-backed one's `../wasm/…` lands on its sibling route
		// instead of climbing out of the mount.
		expect(getBody()).toContain(
			'"@c9up/comet":"/__assets/comet/dist/index.js"',
		);
		// …and the RPC subpath itself is importmapped (no app-side entry needed).
		expect(getBody()).toContain('"@c9up/aurora/rpc":"/__assets/aurora/rpc.js"');
		expect(getBody()).toContain('"@c9up/aurora/api":"/__assets/aurora/api.js"');
	});

	it("importmaps every package aurora's browser runtime imports, @c9up/flare included", async () => {
		// errors.js imports @c9up/flare; left out of the importmap, the bare
		// specifier failed to resolve and no page hydrated. pnpm does not hoist
		// flare into the app, so the app had no way to name it itself.
		const imported = browserBareImports([
			"index.ts",
			"rpc.ts",
			"relay.ts",
			"hydrate.ts",
			"ssr.ts",
		]);
		expect(imported).toContain("@c9up/flare");
		const manager = new AuroraManager({ pages: { root: FIXTURES } });
		const { ctx, getBody } = makeCtx();
		await manager.render(ctx, "Hello", { name: "World" });
		const out = getBody();
		for (const specifier of imported) {
			expect(out).toContain(`"${specifier}":"/__assets/`);
		}
	});

	it("serves a default package once when the app also lists it", () => {
		// The workaround apps used for the missing flare entry: listing it again
		// must not mount the same route twice.
		const manager = new AuroraManager({
			pages: { root: FIXTURES },
			browserPackages: ["@c9up/flare"],
		});
		expect(
			manager.browserPackages.filter((pkg) => pkg.specifier === "@c9up/flare"),
		).toHaveLength(1);
	});

	it("importmaps every browser-facing subpath, and no node-only one", async () => {
		const manager = new AuroraManager({ pages: { root: FIXTURES } });
		const { ctx, getBody } = makeCtx();
		await manager.render(ctx, "Hello", { name: "World" });
		const out = getBody();
		// `relay` is the load-bearing one: it is NOT re-exported from the barrel,
		// so `@c9up/aurora/relay` is the only specifier that reaches it and an
		// app had to hand-write the entry to use the relay client at all.
		expect(out).toContain('"@c9up/aurora/relay":"/__assets/aurora/relay.js"');
		expect(out).toContain(
			'"@c9up/aurora/hydrate":"/__assets/aurora/hydrate.js"',
		);
		expect(out).toContain('"@c9up/aurora/ssr":"/__assets/aurora/ssr.js"');
		// The node-only subpaths must stay out — mapping one hands the browser a
		// specifier resolving to a module it cannot load.
		expect(out).not.toContain("@c9up/aurora/provider");
		expect(out).not.toContain("@c9up/aurora/server");
		expect(out).not.toContain("@c9up/aurora/services/main");
	});

	it("merges a config-level importmap (Adonis config/aurora.ts model — thin controllers)", async () => {
		// The app configures a curated browser entry ONCE in config; controllers
		// then call render() with no importmap of their own.
		const manager = new AuroraManager({
			pages: { root: FIXTURES },
			importmap: { "@c9up/aurora": "/__assets/pages/browser/aurora.js" },
		});
		const { ctx, getBody } = makeCtx();
		await manager.render(ctx, "Hello", { name: "World" });
		const out = getBody();
		// config override wins for @c9up/aurora…
		expect(out).toContain('"@c9up/aurora":"/__assets/pages/browser/aurora.js"');
		// …while aurora's auto rpc + comet entries still come for free.
		expect(out).toContain('"@c9up/aurora/rpc":"/__assets/aurora/rpc.js"');
		expect(out).toContain('"@c9up/comet":"/__assets/comet/dist/index.js"');
	});

	it("AuroraManager.render merges config-level shared props with per-call shared props", async () => {
		const manager = new AuroraManager({
			pages: { root: FIXTURES },
			shared: () => ({ auth: { id: 1 }, flash: "saved" }),
			root: { tag: "main", class: "app-shell" },
			assetsVersion: "config-version",
		});
		manager.pages.register(
			"ManagerShared",
			(props: { auth: { id: number }; flash: string; title: string }) =>
				html`<section data-user="${props.auth.id}" data-flash="${props.flash}">${props.title}</section>`,
		);
		const { ctx, getBody } = makeCtx();

		await manager.render(
			ctx,
			"ManagerShared",
			{ title: "Home" },
			{
				shared: { flash: "override" },
			},
		);

		const out = getBody();
		expect(out).toContain('<main id="aurora-root" class="app-shell">');
		expect(out).toContain('data-user="1"');
		expect(out).toContain('data-flash="override"');
		expect(out).toContain('"version":"config-version"');
	});

	it("honors a custom importmap override + headExtra + rootId", async () => {
		const pages = new Pages({ root: FIXTURES });
		pages.register(
			"Custom",
			(props: { x: string }) => html`<span>${props.x}</span>`,
		);
		const { ctx, getBody } = makeCtx();
		await renderPage(
			ctx,
			pages,
			"Custom",
			{ x: "ok" },
			{
				importmap: { "preact-signals": "/cdn/preact-signals.js" },
				headExtra: "<title>Boom</title>",
				lang: "fr",
				rootId: "app",
			},
		);
		const out = getBody();
		expect(out).toMatch(/<html lang="fr">/);
		expect(out).toContain("<title>Boom</title>");
		expect(out).toContain('"preact-signals":"/cdn/preact-signals.js"');
		// Default aurora entry survives alongside the custom mapping.
		expect(out).toContain('"@c9up/aurora":"/__assets/aurora/index.js"');
		expect(out).toContain('<div id="app">');
		expect(out).toContain('"rootId":"app"');
	});

	it("merges async shared props before invoking the page factory", async () => {
		const pages = new Pages({ root: FIXTURES });
		pages.register(
			"Shared",
			(props: { auth: { id: number }; title: string }) =>
				html`<h1 data-user="${props.auth.id}">${props.title}</h1>`,
		);
		const { ctx, getBody } = makeCtx();

		await renderPage(
			ctx,
			pages,
			"Shared",
			{ title: "Dashboard" },
			{
				shared: async () => ({ auth: { id: 42 }, title: "fallback" }),
			},
		);

		const out = getBody();
		expect(out).toContain('data-user="42"');
		// Page-specific props win over shared props, like Inertia page props.
		expect(out).toContain("<!--$-->Dashboard<!--/$-->");
		expect(out).toContain('"auth":{"id":42}');
		expect(out).toContain('"title":"Dashboard"');
	});

	it("supports a custom root tag/class and serializes an asset version", async () => {
		const pages = new Pages({ root: FIXTURES });
		pages.register("Root", () => html`<span>ok</span>`);
		const { ctx, getBody } = makeCtx();

		await renderPage(
			ctx,
			pages,
			"Root",
			{},
			{
				rootId: "app",
				rootTag: "main",
				rootClass: "min-h-screen",
				assetsVersion: "build-123",
			},
		);

		const out = getBody();
		expect(out).toContain('<main id="app" class="min-h-screen">');
		expect(out).toContain("</main>");
		expect(out).toContain('"version":"build-123"');
	});

	it("escapes </script> sequences embedded in props (XSS guard)", async () => {
		const pages = new Pages({ root: FIXTURES });
		pages.register(
			"Echo",
			(props: { msg: string }) => html`<p>${props.msg}</p>`,
		);
		const { ctx, getBody } = makeCtx();
		await renderPage(ctx, pages, "Echo", {
			msg: "</script><script>alert(1)</script>",
		});
		const out = getBody();
		// The bootstrap JSON must NOT close the script prematurely.
		const dataBlock =
			out.match(
				/<script type="application\/json" data-aurora-page>([\s\S]*?)<\/script>/,
			)?.[1] ?? "";
		expect(dataBlock).not.toContain("</script>");
		// And it must still be JSON the client can read: escaping the marker
		// with a backslash (`<\!--`) produced an invalid escape and killed
		// hydration for the whole page.
		expect(JSON.parse(dataBlock).props.msg).toBe(
			"</script><script>alert(1)</script>",
		);
	});

	it("escapes </script> sequences embedded in the importmap (XSS guard)", async () => {
		const pages = new Pages({ root: FIXTURES });
		pages.register(
			"Plain",
			(props: { x: string }) => html`<span>${props.x}</span>`,
		);
		const { ctx, getBody } = makeCtx();
		await renderPage(
			ctx,
			pages,
			"Plain",
			{ x: "ok" },
			{
				// A "</script>" in a developer-supplied importmap value used to break
				// out of the element — the importmap went through raw JSON.stringify
				// while the page-data block was escaped (audit 2026-06-13).
				importmap: { evil: '/x.js"></script><script>alert(1)</script>' },
			},
		);
		const out = getBody();
		const mapBlock =
			out.match(/<script type="importmap">([\s\S]*?)<\/script>/)?.[1] ?? "";
		expect(mapBlock).not.toContain("</script>");
		expect(JSON.parse(mapBlock).imports.evil).toBe(
			'/x.js"></script><script>alert(1)</script>',
		);
	});

	it("seeds allowlisted request cookies so a page renders the right UI state in SSR", async () => {
		const pages = new Pages({ root: FIXTURES });
		// Mirrors fluveo's sidebar: a cookie-backed boolean drives the width class.
		pages.register("Sidebar", () => {
			const collapsed = cookieState("sidebar", false, booleanCookie);
			return html`<aside class="${() => (collapsed() ? "w-16" : "w-60")}"></aside>`;
		});
		const { ctx, getBody } = makeCtx();
		// A request that exposes only the cookies it was sent.
		const jar: Record<string, string> = { sidebar: "1", session: "secret" };
		ctx.request = { plainCookie: (name: string) => jar[name] ?? null };

		// Real SSR has no `document`; without this happy-dom's `document.cookie`
		// (empty) would shadow the seed and the test wouldn't exercise the path.
		vi.stubGlobal("document", undefined);
		try {
			await renderPage(ctx, pages, "Sidebar", {}, { cookies: ["sidebar"] });
		} finally {
			vi.unstubAllGlobals();
		}
		// SSR rendered the COLLAPSED width because the cookie was seeded — no flash.
		expect(getBody()).toContain('class="w-16"');
	});

	it("reads ONLY the allowlisted cookies (no session/leak) and never serializes them", async () => {
		const pages = new Pages({ root: FIXTURES });
		pages.register("Probe", () => {
			const collapsed = cookieState("sidebar", false, booleanCookie);
			return html`<aside class="${() => (collapsed() ? "w-16" : "w-60")}"></aside>`;
		});
		const { ctx, getBody } = makeCtx();
		const jar: Record<string, string> = { sidebar: "1", session: "secret" };
		ctx.request = { plainCookie: (name: string) => jar[name] ?? null };

		await renderPage(ctx, pages, "Probe", {}, { cookies: ["sidebar"] });
		const out = getBody();
		// The session cookie must NEVER appear in the HTML…
		expect(out).not.toContain("secret");
		// …and cookies are not serialized into the page-data blob at all.
		expect(out).not.toContain('"cookies"');
	});

	it("tolerates a request without cookie support (no allowlist match throws)", async () => {
		const pages = new Pages({ root: FIXTURES });
		pages.register("Plain2", () => html`<span>ok</span>`);
		const { ctx, getBody } = makeCtx(); // ctx.request === {}
		await expect(
			renderPage(ctx, pages, "Plain2", {}, { cookies: ["sidebar"] }),
		).resolves.toBeUndefined();
		expect(getBody()).toContain("<span>ok</span>");
	});

	it("isolates cookie seeds across concurrent async renders", async () => {
		const pages = new Pages({ root: FIXTURES });
		let releaseSlow!: () => void;
		const slowGate = new Promise<void>((resolveGate) => {
			releaseSlow = resolveGate;
		});
		pages.register("SlowCookie", async () => {
			await slowGate;
			const tenant = cookieState("tenant", "missing", {
				parse: (raw) => raw,
				serialize: (value) => value,
			});
			return html`<p>${tenant}</p>`;
		});
		pages.register("FastCookie", () => {
			const tenant = cookieState("tenant", "missing", {
				parse: (raw) => raw,
				serialize: (value) => value,
			});
			return html`<p>${tenant}</p>`;
		});

		const slow = makeCtx();
		slow.ctx.request = {
			plainCookie: (name: string) => (name === "tenant" ? "A" : null),
		};
		const fast = makeCtx();
		fast.ctx.request = {
			plainCookie: (name: string) => (name === "tenant" ? "B" : null),
		};

		vi.stubGlobal("document", undefined);
		try {
			const pendingSlow = renderPage(
				slow.ctx,
				pages,
				"SlowCookie",
				{},
				{
					cookies: ["tenant"],
				},
			);
			await Promise.resolve();
			await renderPage(
				fast.ctx,
				pages,
				"FastCookie",
				{},
				{
					cookies: ["tenant"],
				},
			);
			releaseSlow();
			await pendingSlow;
		} finally {
			vi.unstubAllGlobals();
		}

		expect(fast.getBody()).toContain("<p><!--$-->B<!--/$--></p>");
		expect(slow.getBody()).toContain("<p><!--$-->A<!--/$--></p>");
	});

	it("does not reuse a previous request's route manifest when routes are omitted", async () => {
		const pages = new Pages({ root: FIXTURES });
		pages.register(
			"NeedsRoute",
			() => html`<a href="${urlFor("home")}">home</a>`,
		);

		const first = makeCtx();
		await renderPage(
			first.ctx,
			pages,
			"NeedsRoute",
			{},
			{
				routes: { home: "/first" },
			},
		);
		expect(first.getBody()).toContain('href="/first"');

		const second = makeCtx();
		await expect(
			renderPage(second.ctx, pages, "NeedsRoute", {}),
		).rejects.toThrow("No routes registered");
	});
});

describe("aurora > renderPage > CSP nonce", () => {
	/** A context whose response carries a nonce, the way blackhole seeds it. */
	function ctxWithNonce(nonce?: string): ReturnType<typeof makeCtx> {
		const made = makeCtx();
		if (nonce !== undefined) made.ctx.response.nonce = nonce;
		return made;
	}

	it("stamps the nonce on every inline script it emits", async () => {
		// A policy naming a nonce blocks the inline scripts that lack it, and the
		// page renders but never hydrates. The HTML is byte-identical either
		// way, which is why this only ever showed up in a real browser.
		const pages = new Pages({ root: FIXTURES });
		const { ctx, getBody } = ctxWithNonce("r4nd0m");
		await renderPage(ctx, pages, "Hello", { name: "World" });
		const out = getBody();

		expect(out).toContain('<script nonce="r4nd0m" type="importmap">');
		expect(out).toContain('<script nonce="r4nd0m" type="module">');
		expect(out).toContain(
			'<script nonce="r4nd0m" type="application/json" data-aurora-page>',
		);
		// No inline script may be left without one.
		expect(out).not.toMatch(/<script(?![^>]*\bnonce=)[^>]*>[^<]/);
	});

	it("emits no nonce attribute when the host sets no policy", async () => {
		const pages = new Pages({ root: FIXTURES });
		const { ctx, getBody } = ctxWithNonce();
		await renderPage(ctx, pages, "Hello", { name: "World" });
		expect(getBody()).not.toContain("nonce=");
	});

	it("marks the page as the application's own for blackhole's xss pass", async () => {
		const pages = new Pages({ root: FIXTURES });
		const made = makeCtx();
		const store = new Map<string, unknown>();
		made.ctx.store = store;
		await renderPage(made.ctx, pages, "Hello", { name: "World" });
		expect(store.get("trustedHtml")).toBe(true);
	});

	it("reads the nonce from the request store when it is only there", async () => {
		const pages = new Pages({ root: FIXTURES });
		const made = makeCtx();
		made.ctx.store = {
			get: (key) => (key === "cspNonce" ? "from-store" : undefined),
		};
		await renderPage(made.ctx, pages, "Hello", { name: "World" });
		expect(made.getBody()).toContain('nonce="from-store"');
	});

	it("prefers an explicit option over what the response carries", async () => {
		const pages = new Pages({ root: FIXTURES });
		const { ctx, getBody } = ctxWithNonce("from-response");
		await renderPage(
			ctx,
			pages,
			"Hello",
			{ name: "World" },
			{ nonce: "explicit" },
		);
		expect(getBody()).toContain('nonce="explicit"');
		expect(getBody()).not.toContain("from-response");
	});

	it("escapes the nonce into the attribute", async () => {
		// It comes from the security layer, not from a request — but an attribute
		// is an attribute, and a broken one would swallow the script tag.
		const pages = new Pages({ root: FIXTURES });
		const { ctx, getBody } = ctxWithNonce('a"b');
		await renderPage(ctx, pages, "Hello", { name: "World" });
		expect(getBody()).toContain('nonce="a&quot;b"');
	});

	it("escapes lang, rootId and rootClass into their attributes", async () => {
		// Each comes from the application, often from config or a locale, and a
		// quote in any of them would close the attribute and open a handler.
		const pages = new Pages({ root: FIXTURES });
		const { ctx, getBody } = makeCtx();
		await renderPage(
			ctx,
			pages,
			"Hello",
			{ name: "World" },
			{
				lang: 'fr" onload="alert(1)',
				rootId: 'app" onclick="alert(2)',
				rootClass: 'shell" onmouseover="alert(3)<x',
			},
		);
		const out = getBody();
		expect(out).toContain('<html lang="fr&quot; onload=&quot;alert(1)">');
		expect(out).toContain(
			'<div id="app&quot; onclick=&quot;alert(2)" class="shell&quot; onmouseover=&quot;alert(3)&lt;x">',
		);
		// The markup only: the page data repeats rootId as JSON, where the quote
		// is `\"` inside a script that is not HTML.
		const markup = out.replace(
			/<script type="application\/json" data-aurora-page>[^<]*<\/script>/,
			"",
		);
		expect(markup.length).toBeLessThan(out.length);
		for (const handler of ["onload=", "onclick=", "onmouseover="]) {
			expect(markup).not.toContain(`" ${handler}`);
		}
	});
});

describe("aurora > renderPage seeds from either cookie reader", () => {
	const sidebarPages = () => {
		const pages = new Pages({ root: FIXTURES });
		pages.register("Sidebar", () => {
			const collapsed = cookieState("sidebar", false, booleanCookie);
			return html`<aside class="${() => (collapsed() ? "w-16" : "w-60")}"></aside>`;
		});
		return pages;
	};

	const render = async (request: unknown) => {
		const { ctx, getBody } = makeCtx();
		ctx.request = request as typeof ctx.request;
		vi.stubGlobal("document", undefined);
		try {
			await renderPage(
				ctx,
				sidebarPages(),
				"Sidebar",
				{},
				{ cookies: ["sidebar"] },
			);
		} finally {
			vi.unstubAllGlobals();
		}
		return getBody();
	};

	it("prefers the unsigned read when the host offers both", async () => {
		// The signed read would verify and find nothing: the browser wrote
		// these cookies itself, so they carry no signature.
		const body = await render({
			plainCookie: (name: string) => (name === "sidebar" ? "1" : null),
			cookie: () => null,
		});

		expect(body).toContain('class="w-16"');
	});

	it("falls back to cookie() for a host that offers only that", async () => {
		// Rendering default state and saying nothing is the flash this exists
		// to prevent.
		const body = await render({
			cookie: (name: string) => (name === "sidebar" ? "1" : null),
		});

		expect(body).toContain('class="w-16"');
	});

	it("seeds nothing when the host reads no cookies at all", async () => {
		expect(await render({})).toContain('class="w-60"');
	});

	it("reads a cookie under the encoded name cookie.set gave it in the browser", async () => {
		// nebula's sidebar: cookie.set('nebula:sidebar', …) writes
		// `nebula%3Asidebar`, and the host decodes values, not names. Read
		// under the raw name only, the seed stayed empty and the page
		// rendered expanded, then collapsed on hydration.
		const pages = new Pages({ root: FIXTURES });
		pages.register("NebulaSidebar", () => {
			const collapsed = cookieState("nebula:sidebar", false, booleanCookie);
			return html`<aside class="${() => (collapsed() ? "w-16" : "w-60")}"></aside>`;
		});
		const jar: Record<string, string> = { "nebula%3Asidebar": "1" };
		const { ctx, getBody } = makeCtx();
		ctx.request = { plainCookie: (name: string) => jar[name] ?? null };
		vi.stubGlobal("document", undefined);
		try {
			await renderPage(
				ctx,
				pages,
				"NebulaSidebar",
				{},
				{ cookies: ["nebula:sidebar"] },
			);
		} finally {
			vi.unstubAllGlobals();
		}

		expect(getBody()).toContain('class="w-16"');
	});

	it("prefers the plain name when the request carries both spellings", async () => {
		const pages = new Pages({ root: FIXTURES });
		pages.register("Both", () => {
			const collapsed = cookieState("a:b", false, booleanCookie);
			return html`<aside class="${() => (collapsed() ? "w-16" : "w-60")}"></aside>`;
		});
		const jar: Record<string, string> = { "a:b": "1", "a%3Ab": "0" };
		const { ctx, getBody } = makeCtx();
		ctx.request = { plainCookie: (name: string) => jar[name] ?? null };
		vi.stubGlobal("document", undefined);
		try {
			await renderPage(ctx, pages, "Both", {}, { cookies: ["a:b"] });
		} finally {
			vi.unstubAllGlobals();
		}

		expect(getBody()).toContain('class="w-16"');
	});
});

describe("aurora > renderPage > jsonLd", () => {
	const product = {
		"@context": "https://schema.org",
		"@type": "Product",
		name: "</script><script>alert(1)</script>\u2028",
	};

	it("writes the page's JSON-LD in <head>, with the nonce, unbreakable", async () => {
		const pages = new Pages({ root: FIXTURES });
		const { ctx, getBody } = makeCtx();
		ctx.response.nonce = "n0nce";
		await renderPage(
			ctx,
			pages,
			"Hello",
			{ name: "World" },
			{ jsonLd: product },
		);
		const out = getBody();
		const head = out.slice(0, out.indexOf("</head>"));
		const match =
			/<script nonce="n0nce" type="application\/ld\+json">([\s\S]*?)<\/script>/.exec(
				head,
			);
		expect(match).not.toBeNull();
		expect(match?.[1]).not.toMatch(/[<>&\u2028]/);
		expect(JSON.parse(match?.[1] ?? "")).toEqual(product);
	});

	it("writes no JSON-LD script without structured data", async () => {
		const pages = new Pages({ root: FIXTURES });
		const { ctx, getBody } = makeCtx();
		await renderPage(ctx, pages, "Hello", { name: "World" });
		expect(getBody()).not.toContain("ld+json");
	});
});

describe("aurora > renderPage > the server renders what the client hydrates", () => {
	class User {
		readonly email = "a@b.c";
		readonly password = "$argon2id$secret-hash";
		readonly createdAt = new Date(0);
		toJSON(): Record<string, unknown> {
			return { email: this.email, createdAt: this.createdAt.toISOString() };
		}
	}

	it("hands the factory the props round-tripped through JSON", async () => {
		const pages = new Pages({ root: FIXTURES });
		const received: unknown[] = [];
		pages.register("Profile", (props: unknown) => {
			received.push(props);
			const user =
				typeof props === "object" && props !== null
					? Reflect.get(props, "user")
					: undefined;
			const createdAt =
				typeof user === "object" && user !== null
					? Reflect.get(user, "createdAt")
					: undefined;
			const password =
				typeof user === "object" && user !== null
					? Reflect.get(user, "password")
					: undefined;
			return html`<p>${String(createdAt)}</p><i>${String(password)}</i>`;
		});
		const { ctx, getBody } = makeCtx();
		await renderPage(ctx, pages, "Profile", { user: new User() });

		// The factory sees exactly the client's data: the ISO string, not a
		// Date, and no key the model's toJSON() hides.
		expect(received).toEqual([
			{ user: { email: "a@b.c", createdAt: "1970-01-01T00:00:00.000Z" } },
		]);
		const out = getBody();
		expect(out).not.toContain("secret-hash");
		expect(out).toContain("<p><!--$-->1970-01-01T00:00:00.000Z<!--/$--></p>");
		expect(out).toContain(
			'"props":{"user":{"email":"a@b.c","createdAt":"1970-01-01T00:00:00.000Z"}}',
		);
	});

	it("round-trips shared props too", async () => {
		const pages = new Pages({ root: FIXTURES });
		const received: unknown[] = [];
		pages.register("Shared", (props: unknown) => {
			received.push(props);
			return html`<p></p>`;
		});
		const { ctx } = makeCtx();
		await renderPage(
			ctx,
			pages,
			"Shared",
			{ title: "x" },
			{ shared: { at: new Date(0) } },
		);
		expect(received).toEqual([{ at: "1970-01-01T00:00:00.000Z", title: "x" }]);
	});
});

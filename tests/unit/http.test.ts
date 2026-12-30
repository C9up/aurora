import { afterEach, describe, expect, it, vi } from "vitest";
import { E_AURORA_HTTP_REQUEST_FAILED } from "../../src/errors.js";
import { HttpClient, http, isAbortError, isHttpError } from "../../src/http.js";

/** Narrow away null/undefined without a `!` assertion (which lies to the compiler). */
function defined<T>(value: T | null | undefined): T {
	if (value == null) throw new Error("expected a defined value");
	return value;
}

interface Call {
	url: string;
	init: RequestInit;
}

/** Stub `fetch`, recording each call; `responder` produces the Response per call. */
function stubFetch(responder: (call: Call) => Response): Call[] {
	const calls: Call[] = [];
	vi.stubGlobal(
		"fetch",
		vi.fn((url: string, init: RequestInit = {}) => {
			const call = { url, init };
			calls.push(call);
			return Promise.resolve(responder(call));
		}),
	);
	return calls;
}

function json(data: unknown, status = 200): Response {
	return new Response(JSON.stringify(data), {
		status,
		headers: { "content-type": "application/json" },
	});
}

describe("aurora > http > HttpClient", () => {
	afterEach(() => vi.unstubAllGlobals());

	it("get parses a JSON response", async () => {
		stubFetch(() => json({ ok: true, user: { id: 1 } }));
		const client = new HttpClient();
		const data = await client.get<{ ok: boolean; user: { id: number } }>(
			"/auth/me",
		);
		expect(data).toEqual({ ok: true, user: { id: 1 } });
	});

	it("injects a static bearer token", async () => {
		const calls = stubFetch(() => json({}));
		const client = new HttpClient({ token: "abc" });
		await client.get("/me");
		expect(
			new Headers(defined(calls[0]).init.headers).get("authorization"),
		).toBe("Bearer abc");
	});

	it("reads a token getter fresh on each request", async () => {
		const calls = stubFetch(() => json({}));
		let token = "t1";
		const client = new HttpClient({ token: () => token });
		await client.get("/me");
		token = "t2";
		await client.get("/me");
		expect(
			new Headers(defined(calls[0]).init.headers).get("authorization"),
		).toBe("Bearer t1");
		expect(
			new Headers(defined(calls[1]).init.headers).get("authorization"),
		).toBe("Bearer t2");
	});

	it("does not override a caller-set Authorization header", async () => {
		const calls = stubFetch(() => json({}));
		const client = new HttpClient({ token: "abc" });
		await client.get("/me", { headers: { Authorization: "Bearer custom" } });
		expect(
			new Headers(defined(calls[0]).init.headers).get("authorization"),
		).toBe("Bearer custom");
	});

	it("JSON-encodes a plain-object body and sets content-type", async () => {
		const calls = stubFetch(() => json({}));
		const client = new HttpClient();
		await client.post("/users", { name: "Ada" });
		const { init } = defined(calls[0]);
		expect(init.method).toBe("POST");
		expect(new Headers(init.headers).get("content-type")).toBe(
			"application/json",
		);
		expect(
			typeof init.body === "string" ? JSON.parse(init.body) : null,
		).toEqual({ name: "Ada" });
	});

	it("passes FormData through without a JSON content-type", async () => {
		const calls = stubFetch(() => json({}));
		const client = new HttpClient();
		const form = new FormData();
		form.append("file", "x");
		await client.post("/upload", form);
		const { init } = defined(calls[0]);
		expect(init.body).toBe(form);
		expect(new Headers(init.headers).get("content-type")).toBeNull();
	});

	it("prepends baseURL but leaves absolute URLs untouched", async () => {
		const calls = stubFetch(() => json({}));
		const client = new HttpClient({ baseURL: "https://api.test" });
		await client.get("/a");
		await client.get("https://other.test/b");
		expect(defined(calls[0]).url).toBe("https://api.test/a");
		expect(defined(calls[1]).url).toBe("https://other.test/b");
	});

	it("does not send managed bearer auth to cross-origin absolute URLs by default", async () => {
		const calls = stubFetch(() => json({}));
		const client = new HttpClient({
			baseURL: "https://api.test",
			token: "secret",
		});

		await client.get("https://other.test/b");

		expect(defined(calls[0]).url).toBe("https://other.test/b");
		expect(
			new Headers(defined(calls[0]).init.headers).get("authorization"),
		).toBeNull();
	});

	it("strips default Authorization on cross-origin absolute URLs unless explicitly allowed", async () => {
		const calls = stubFetch(() => json({}));
		const client = new HttpClient({
			baseURL: "https://api.test",
			headers: { Authorization: "Bearer default" },
		});

		await client.get("https://other.test/b");
		await client.get("https://other.test/c", { allowCrossOriginAuth: true });
		await client.get("https://other.test/d", {
			headers: { Authorization: "Bearer explicit" },
		});

		expect(
			new Headers(defined(calls[0]).init.headers).get("authorization"),
		).toBeNull();
		expect(
			new Headers(defined(calls[1]).init.headers).get("authorization"),
		).toBe("Bearer default");
		expect(
			new Headers(defined(calls[2]).init.headers).get("authorization"),
		).toBe("Bearer explicit");
	});

	it("appends query params, skipping null/undefined", async () => {
		const calls = stubFetch(() => json({}));
		const client = new HttpClient();
		await client.get("/search", {
			query: { q: "hi", page: 2, empty: null, missing: undefined },
		});
		expect(defined(calls[0]).url).toBe("/search?q=hi&page=2");
	});

	it("throws E_AURORA_HTTP_REQUEST_FAILED with status and parsed body on non-2xx", async () => {
		stubFetch(() => json({ message: "nope" }, 422));
		const client = new HttpClient();
		await expect(client.get("/x")).rejects.toMatchObject({
			name: "E_AURORA_HTTP_REQUEST_FAILED",
			code: "E_AURORA_HTTP_REQUEST_FAILED",
			status: 422,
			data: { message: "nope" },
		});
		const err = await client.get("/x").catch((e) => e);
		expect(err).toBeInstanceOf(E_AURORA_HTTP_REQUEST_FAILED);
	});

	it.each([
		["application/vnd.api+json", true],
		["application/problem+json; charset=utf-8", true],
		["Application/JSON", true],
		["application/json-seq", false],
		["text/plain", false],
	])("reads a refusal sent as %s", async (type, parsed) => {
		const text = '{"title":"Required"}';
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async () =>
					new Response(text, {
						status: 422,
						headers: { "content-type": type },
					}),
			),
		);
		const error = await new HttpClient().get("/a").catch((e: unknown) => e);
		expect(isHttpError(error) && error.data).toEqual(
			parsed ? { title: "Required" } : text,
		);
	});

	it("returns null for a 204 No Content response", async () => {
		stubFetch(() => new Response(null, { status: 204 }));
		const client = new HttpClient();
		expect(await client.delete("/x")).toBeNull();
	});

	it("uses a parse validator when provided", async () => {
		stubFetch(() => json({ n: "7" }));
		const client = new HttpClient();
		const n = await client.get("/x", {
			parse: (raw) => Number((raw as { n: string }).n),
		});
		expect(n).toBe(7);
	});

	it("raw() returns the Response without parsing or throwing", async () => {
		stubFetch(() => json({ a: 1 }, 500));
		const client = new HttpClient();
		const res = await client.raw("GET", "/x");
		expect(res.status).toBe(500);
		expect(await res.json()).toEqual({ a: 1 });
	});

	it("extend() merges defaults", async () => {
		const calls = stubFetch(() => json({}));
		const base = new HttpClient({ baseURL: "https://api.test" });
		const authed = base.extend({ token: "abc" });
		await authed.get("/me");
		expect(defined(calls[0]).url).toBe("https://api.test/me");
		expect(
			new Headers(defined(calls[0]).init.headers).get("authorization"),
		).toBe("Bearer abc");
	});

	it("exposes a default same-origin `http` instance", async () => {
		const calls = stubFetch(() => json({ ok: true }));
		await http.get("/ping");
		expect(defined(calls[0]).url).toBe("/ping");
	});

	it("manages default headers via setHeader/setHeaders/removeHeader", async () => {
		const calls = stubFetch(() => json({}));
		const client = new HttpClient();
		client
			.setHeader("X-App", "ream")
			.setHeaders({ "Accept-Language": "fr", "X-Trace": "1" })
			.removeHeader("x-trace");
		await client.get("/x");
		const sent = new Headers(defined(calls[0]).init.headers);
		expect(sent.get("x-app")).toBe("ream");
		expect(sent.get("accept-language")).toBe("fr");
		expect(sent.get("x-trace")).toBeNull();
	});

	it("setHeader replaces case-insensitively (no duplicate keys)", async () => {
		const calls = stubFetch(() => json({}));
		const client = new HttpClient({
			headers: { "content-type": "text/plain" },
		});
		client.setHeader("Content-Type", "application/xml");
		await client.get("/x");
		expect(
			new Headers(defined(calls[0]).init.headers).get("content-type"),
		).toBe("application/xml");
		expect(client.getHeaders()).toEqual({ "Content-Type": "application/xml" });
	});

	it("per-request headers override the managed defaults", async () => {
		const calls = stubFetch(() => json({}));
		const client = new HttpClient().setHeader("X-App", "ream");
		await client.get("/x", { headers: { "X-App": "override" } });
		expect(new Headers(defined(calls[0]).init.headers).get("x-app")).toBe(
			"override",
		);
	});
});

describe("aurora > http > error handling (attempt / isHttpError)", () => {
	afterEach(() => vi.unstubAllGlobals());

	it("attempt() resolves ok:true with data on a 2xx", async () => {
		stubFetch(() => json({ id: 1 }));
		const api = new HttpClient();
		const r = await api.attempt(api.get<{ id: number }>("/x"));
		expect(r.ok).toBe(true);
		if (r.ok) expect(r.data).toEqual({ id: 1 });
	});

	it("attempt() resolves ok:false with the HTTP error on a non-2xx", async () => {
		stubFetch(() => json({ error: "bad" }, 422));
		const api = new HttpClient();
		const r = await api.attempt(api.post("/x", {}));
		expect(r.ok).toBe(false);
		if (!r.ok) {
			expect(r.error).toBeInstanceOf(E_AURORA_HTTP_REQUEST_FAILED);
			expect(r.error.status).toBe(422);
			expect(r.error.data).toEqual({ error: "bad" });
		}
	});

	it("attempt() rethrows a non-HTTP transport error", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(() => Promise.reject(new TypeError("Failed to fetch"))),
		);
		const api = new HttpClient();
		await expect(api.attempt(api.get("/x"))).rejects.toBeInstanceOf(TypeError);
	});

	it("isHttpError narrows", () => {
		const err = new E_AURORA_HTTP_REQUEST_FAILED(
			new Response(null, { status: 500 }),
			null,
		);
		expect(isHttpError(err)).toBe(true);
		expect(isHttpError(new Error("x"))).toBe(false);
		expect(isHttpError(null)).toBe(false);
	});
});

describe("aurora > http > abort & timeout", () => {
	afterEach(() => vi.unstubAllGlobals());

	it("forwards a per-request abort signal to fetch", async () => {
		const calls = stubFetch(() => json({}));
		const controller = new AbortController();
		await new HttpClient().get("/x", { signal: controller.signal });
		expect(defined(calls[0]).init.signal).toBeInstanceOf(AbortSignal);
	});

	it("attaches an abort signal when a timeout is configured", async () => {
		const calls = stubFetch(() => json({}));
		await new HttpClient({ timeout: 5000 }).get("/x");
		expect(defined(calls[0]).init.signal).toBeInstanceOf(AbortSignal);
	});

	it("sends no signal when neither timeout nor signal is given", async () => {
		const calls = stubFetch(() => json({}));
		await new HttpClient().get("/x");
		expect(defined(calls[0]).init.signal).toBeUndefined();
	});

	it("a request aborted via its signal rejects with an abort error", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(
				(_url: string, init: RequestInit = {}) =>
					new Promise((_resolve, reject) => {
						init.signal?.addEventListener("abort", () =>
							reject(
								Object.assign(new Error("aborted"), { name: "AbortError" }),
							),
						);
					}),
			),
		);
		const api = new HttpClient();
		const controller = new AbortController();
		const pending = api.get("/x", { signal: controller.signal });
		controller.abort();
		await expect(pending).rejects.toSatisfy(isAbortError);
	});

	it("isAbortError recognizes AbortError and TimeoutError only", () => {
		const abort = Object.assign(new Error("a"), { name: "AbortError" });
		const timeout = Object.assign(new Error("t"), { name: "TimeoutError" });
		expect(isAbortError(abort)).toBe(true);
		expect(isAbortError(timeout)).toBe(true);
		expect(isAbortError(new Error("other"))).toBe(false);
		expect(isAbortError(null)).toBe(false);
	});
});

describe("aurora > http > the CSRF header the server is waiting for", () => {
	afterEach(() => {
		vi.unstubAllGlobals();
		document.cookie = "XSRF-TOKEN=; expires=Thu, 01 Jan 1970 00:00:00 GMT";
	});

	/** Read a header without pinning its capitalisation. */
	function header(call: Call | undefined, name: string): string | undefined {
		const wanted = name.toLowerCase();
		const headers = call?.init.headers;
		if (headers === undefined) return undefined;
		for (const [key, value] of Object.entries(
			headers as Record<string, string>,
		)) {
			if (key.toLowerCase() === wanted) return value;
		}
		return undefined;
	}

	it("echoes the XSRF-TOKEN cookie on a same-origin request", async () => {
		// `form()`'s documented submit goes through this client. It sent no
		// header at all, so every POST from it was refused the moment an
		// application turned CSRF on — while `rpc.ts` and `relay.ts` both
		// described their own copies as mirroring a method this class never had.
		document.cookie = "XSRF-TOKEN=abc.def";
		const calls = stubFetch(() => json({ ok: true }));

		await new HttpClient().post("/auth/login", { email: "a@b.c" });

		expect(header(calls[0], "X-XSRF-TOKEN")).toBe("abc.def");
	});

	it("sends it on every method, not only the unsafe ones", async () => {
		document.cookie = "XSRF-TOKEN=abc.def";
		const calls = stubFetch(() => json({ ok: true }));
		const client = new HttpClient();

		await client.get("/me");
		await client.put("/me", {});
		await client.delete("/me");

		for (const call of calls) {
			expect(header(call, "X-XSRF-TOKEN")).toBe("abc.def");
		}
	});

	it("sends nothing when there is no cookie", async () => {
		// A bearer-authed API is CSRF-exempt and seeds no cookie. Sending an
		// empty header there would be noise the server has to decide about.
		const calls = stubFetch(() => json({ ok: true }));

		await new HttpClient().post("/rpc", {});

		expect(header(calls[0], "X-XSRF-TOKEN")).toBeUndefined();
	});

	it("does not hand the token to another origin", async () => {
		// The token authenticates this page's session. A client whose baseURL is
		// a third-party API would pass a "matches my baseURL" check and hand it
		// to whoever runs that host.
		document.cookie = "XSRF-TOKEN=abc.def";
		const calls = stubFetch(() => json({ ok: true }));

		await new HttpClient({ baseURL: "https://api.example.com" }).post(
			"/track",
			{},
		);

		expect(header(calls[0], "X-XSRF-TOKEN")).toBeUndefined();
	});

	it("leaves a header the caller set", async () => {
		document.cookie = "XSRF-TOKEN=abc.def";
		const calls = stubFetch(() => json({ ok: true }));

		await new HttpClient().post(
			"/auth/login",
			{},
			{ headers: { "X-XSRF-TOKEN": "mine" } },
		);

		expect(header(calls[0], "X-XSRF-TOKEN")).toBe("mine");
	});

	it("can be turned off, per client and per request", async () => {
		document.cookie = "XSRF-TOKEN=abc.def";
		const calls = stubFetch(() => json({ ok: true }));

		await new HttpClient({ xsrf: false }).post("/a", {});
		await new HttpClient().post("/b", {}, { xsrf: false });

		expect(header(calls[0], "X-XSRF-TOKEN")).toBeUndefined();
		expect(header(calls[1], "X-XSRF-TOKEN")).toBeUndefined();
	});

	it("reads the cookie and header names the app configured", async () => {
		document.cookie = "csrf_token=zzz";
		const calls = stubFetch(() => json({ ok: true }));

		await new HttpClient({
			xsrfCookieName: "csrf_token",
			xsrfHeaderName: "X-CSRF-TOKEN",
		}).post("/a", {});

		expect(header(calls[0], "X-CSRF-TOKEN")).toBe("zzz");
		document.cookie = "csrf_token=; expires=Thu, 01 Jan 1970 00:00:00 GMT";
	});

	it("survives extend(), and extend() can still override it", async () => {
		document.cookie = "csrf_token=zzz";
		const calls = stubFetch(() => json({ ok: true }));
		const base = new HttpClient({
			xsrfCookieName: "csrf_token",
			xsrfHeaderName: "X-CSRF-TOKEN",
		});

		await base.extend({ token: "abc" }).post("/a", {});
		await base.extend({ xsrfHeaderName: "X-Other" }).post("/b", {});
		await new HttpClient({ xsrf: false }).extend({}).post("/c", {});

		expect(header(calls[0], "X-CSRF-TOKEN")).toBe("zzz");
		expect(header(calls[1], "X-Other")).toBe("zzz");
		expect(header(calls[1], "X-CSRF-TOKEN")).toBeUndefined();
		expect(header(calls[2], "X-XSRF-TOKEN")).toBeUndefined();
		document.cookie = "csrf_token=; expires=Thu, 01 Jan 1970 00:00:00 GMT";
	});
});

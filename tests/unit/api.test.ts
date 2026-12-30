import { afterEach, describe, expect, it, vi } from "vitest";
import { type Api, createApi, Service } from "../../src/api.js";
import { command, isHttpError } from "../../src/index.js";
import { createRpcClient, isRpcError } from "../../src/rpc.js";

interface Sent {
	url: string;
	headers: Headers;
	body?: { id: number; method: string; params: unknown };
}

type Answer = (sent: Sent) => Response | Promise<Response>;

function server(answer: Answer): Sent[] {
	const sent: Sent[] = [];
	vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
		const request: Sent = {
			url,
			headers: new Headers(init.headers),
			body: typeof init.body === "string" ? JSON.parse(init.body) : undefined,
		};
		sent.push(request);
		return answer(request);
	});
	return sent;
}

const result: Answer = ({ body }) =>
	Response.json({ jsonrpc: "2.0", id: body?.id, result: body?.method ?? null });
const rpcRefusal =
	(code: number): Answer =>
	({ body }) =>
		Response.json({
			jsonrpc: "2.0",
			id: body?.id,
			error: { code, message: "no" },
		});
const status =
	(code: number): Answer =>
	() =>
		Response.json({}, { status: code });

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("aurora > api > createApi", () => {
	it("signs REST and RPC alike, with the token of the moment", async () => {
		const sent = server(result);
		let token: string | null = "t1";
		const api = createApi({ baseURL: "/v1", token: () => token });
		expect(await api.call("client.list", { page: 1 })).toBe("client.list");
		token = "t2";
		await api.get("/me");
		token = null;
		await api.notify("seen");
		expect(sent.map((s) => [s.url, s.headers.get("authorization")])).toEqual([
			["/v1/rpc", "Bearer t1"],
			["/v1/me", "Bearer t2"],
			["/v1/rpc", null],
		]);
		expect(sent[0]?.body?.params).toEqual({ page: 1 });
	});

	it("sends the XSRF header with a cookie session, REST and RPC", async () => {
		document.cookie = "XSRF-TOKEN=abc; path=/";
		try {
			const sent = server(result);
			const api = createApi();
			await api.get("/me");
			await api.post("/clients", { name: "Ada" });
			await api.call("client.list");
			expect(sent.map((s) => s.url)).toEqual(["/me", "/clients", "/rpc"]);
			for (const { headers } of sent) {
				expect(headers.get("x-xsrf-token")).toBe("abc");
				expect(headers.has("authorization")).toBe(false);
			}
		} finally {
			document.cookie = "XSRF-TOKEN=; path=/; max-age=0";
		}
	});

	it("signs another origin with the token, and keeps the XSRF cookie from it", async () => {
		document.cookie = "XSRF-TOKEN=abc; path=/";
		try {
			const sent = server(result);
			const api = createApi({
				baseURL: "https://other.test",
				token: () => "t",
			});
			await api.get("/me");
			await api.post("/clients", { name: "Ada" });
			await api.call("client.list");
			expect(sent.map((s) => s.url)).toEqual([
				"https://other.test/me",
				"https://other.test/clients",
				"https://other.test/rpc",
			]);
			for (const { headers } of sent) {
				expect(headers.get("authorization")).toBe("Bearer t");
				expect(headers.has("x-xsrf-token")).toBe(false);
			}
		} finally {
			document.cookie = "XSRF-TOKEN=; path=/; max-age=0";
		}
	});

	it("reads nothing when created, and takes another RPC address", async () => {
		const token = vi.fn(() => "t");
		const api = createApi({ rpcUrl: "/admin/rpc", token });
		expect(token).not.toHaveBeenCalled();
		const sent = server(result);
		await api.call("a");
		await api.extend({ headers: { "x-a": "1" } }).call("b");
		expect(sent.map((s) => s.url)).toEqual(["/admin/rpc", "/admin/rpc"]);
		expect(sent[1]?.headers.get("x-a")).toBe("1");
	});

	it("checks a result with parse", async () => {
		server(result);
		const parse = (data: unknown) => {
			if (typeof data !== "number") throw new Error("not a number");
			return data;
		};
		await expect(createApi().call("a", {}, { parse })).rejects.toThrow(
			"not a number",
		);
	});
});

describe("aurora > api > a session that is over", () => {
	it.each([
		["an HTTP 401", status(401), 1],
		["ream's RPC code", rpcRefusal(-32001), 1],
		["a 403", status(403), 0],
		["a refused RPC right", rpcRefusal(-32003), 0],
		["a server error", status(500), 0],
	])("%s", async (_name, answer, times) => {
		server(answer);
		const onUnauthorized = vi.fn();
		const api = createApi({ onUnauthorized });
		await expect(api.call("a")).rejects.toThrow();
		expect(onUnauthorized).toHaveBeenCalledTimes(times);
	});

	it("is told for every kind of request, and the caller still gets the error", async () => {
		vi.stubGlobal("XMLHttpRequest", undefined);
		server(status(401));
		const onUnauthorized = vi.fn();
		const api = createApi({ onUnauthorized });
		const requests = [
			() => api.get("/a"),
			() => api.upload("/a", { x: 1 }),
			() => api.blob("/a"),
			() => api.download("/a"),
			() => api.notify("a"),
			() => api.extend({ headers: {} }).get("/a"),
		];
		for (const [index, request] of requests.entries()) {
			const error = await request().catch((e: unknown) => e);
			expect(isHttpError(error) && error.status).toBe(401);
			expect(onUnauthorized).toHaveBeenCalledTimes(index + 1);
			expect(onUnauthorized).toHaveBeenLastCalledWith(error);
		}
	});

	it("is told once for requests refused together, and again later", async () => {
		server(status(401));
		const onUnauthorized = vi.fn();
		const api = createApi({ onUnauthorized });
		const quiet = (p: Promise<unknown>) => p.catch(() => undefined);
		await Promise.all([
			quiet(api.get("/a")),
			quiet(api.call("b")),
			quiet(api.extend({}).get("/c")),
		]);
		expect(onUnauthorized).toHaveBeenCalledTimes(1);
		await quiet(api.get("/a"));
		expect(onUnauthorized).toHaveBeenCalledTimes(2);
	});

	it("is not told for a sign-in, raw(), nor another origin", async () => {
		server(status(401));
		const onUnauthorized = vi.fn();
		const api = createApi({ baseURL: "https://app.test", onUnauthorized });
		const quiet = (p: Promise<unknown>) => p.catch(() => undefined);
		await quiet(api.post("/login", {}, { onUnauthorized: false }));
		await quiet(api.call("auth.login", {}, { onUnauthorized: false }));
		await api.raw("GET", "/a");
		await quiet(api.get("https://other.test/a"));
		await quiet(api.extend({ baseURL: "https://other.test" }).get("/a"));
		expect(onUnauthorized).not.toHaveBeenCalled();
	});

	it("follows the app's own codes", async () => {
		const onUnauthorized = vi.fn();
		const api = createApi({
			onUnauthorized,
			isUnauthorized: (e) => isRpcError(e) && e.code === -32000,
		});
		server(rpcRefusal(-32001));
		await expect(api.call("a")).rejects.toThrow();
		expect(onUnauthorized).not.toHaveBeenCalled();
		server(rpcRefusal(-32000));
		await expect(api.call("a")).rejects.toThrow();
		expect(onUnauthorized).toHaveBeenCalledTimes(1);
	});

	it("extend() inherits the one of the two options it is not given", async () => {
		server(rpcRefusal(-32000));
		const parents = vi.fn();
		const childs = vi.fn();
		const isUnauthorized = (e: unknown) => isRpcError(e) && e.code === -32000;
		const caught = (api: Api) => api.call("a").catch(() => undefined);

		await caught(
			createApi({ onUnauthorized: parents, isUnauthorized }).extend({
				onUnauthorized: childs,
			}),
		);
		expect(childs).toHaveBeenCalledTimes(1);
		expect(parents).not.toHaveBeenCalled();

		await caught(
			createApi({ onUnauthorized: parents }).extend({ isUnauthorized }),
		);
		expect(parents).toHaveBeenCalledTimes(1);

		await caught(
			createApi({
				baseURL: "https://app.test",
				onUnauthorized: parents,
			}).extend({ baseURL: "https://other.test", isUnauthorized }),
		);
		expect(parents).toHaveBeenCalledTimes(1);
	});

	it("is told of a 401 on the RPC address itself, once for a call", async () => {
		server(status(401));
		const onUnauthorized = vi.fn();
		const api = createApi({ onUnauthorized });
		const caught = (p: Promise<unknown>) => p.catch(() => undefined);
		await caught(api.post("/rpc", {}));
		expect(onUnauthorized).toHaveBeenCalledTimes(1);
		await caught(createRpcClient({ http: api }).call("a"));
		expect(onUnauthorized).toHaveBeenCalledTimes(2);
		await caught(api.call("a"));
		expect(onUnauthorized).toHaveBeenCalledTimes(3);
		await caught(api.call("a", {}, { onUnauthorized: false }));
		expect(onUnauthorized).toHaveBeenCalledTimes(3);
	});

	it("a predicate that throws does not hide what failed", async () => {
		const logged = vi.spyOn(console, "error").mockImplementation(() => {});
		const offline = new TypeError("Failed to fetch");
		server(() => Promise.reject(offline));
		const onUnauthorized = vi.fn();
		const api = createApi({
			onUnauthorized,
			isUnauthorized: () => {
				throw new Error("mine");
			},
		});
		await expect(api.get("/a")).rejects.toBe(offline);
		expect(logged).toHaveBeenCalledTimes(1);
		expect(onUnauthorized).not.toHaveBeenCalled();
	});

	it("a handler that throws does not hide the refusal", async () => {
		const logged = vi.spyOn(console, "error").mockImplementation(() => {});
		server(status(401));
		const api = createApi({
			onUnauthorized: () => {
				throw new Error("mine");
			},
		});
		const error = await api.get("/a").catch((e: unknown) => e);
		expect(isHttpError(error)).toBe(true);
		expect(logged).toHaveBeenCalledTimes(1);
	});
});

describe("aurora > api > Service", () => {
	class Clients extends Service {
		override prefix = "client";
		list() {
			return this.call<string[]>("list", { page: 1 });
		}
		seen() {
			return this.notify("seen");
		}
		/** Named like the verb it calls. */
		upload(id: string) {
			return this.api.upload(`/clients/${id}`, { a: 1 });
		}
	}
	class Bare extends Service {
		ping() {
			return this.call("ping");
		}
	}

	it("prefixes its RPC methods, and reaches the verbs", async () => {
		vi.stubGlobal("XMLHttpRequest", undefined);
		const sent = server(result);
		const api = createApi();
		const clients = new Clients(api);
		expect(await clients.list()).toBe("client.list");
		await clients.seen();
		expect(await new Bare(api).ping()).toBe("ping");
		await clients.upload("7").catch(() => undefined);
		expect(sent.map((s) => s.body?.method ?? s.url)).toEqual([
			"client.list",
			"client.seen",
			"ping",
			"/clients/7",
		]);
	});

	it("is a task of command(), and takes a false api in a test", async () => {
		const call = vi.fn(async () => ["Ada"]);
		const fake: Api = Object.assign(createApi(), { call });
		const clients = new Clients(fake);
		const load = command(() => clients.list());
		await load.run();
		expect(load.data()).toEqual(["Ada"]);
		expect(call).toHaveBeenCalledWith("client.list", { page: 1 }, undefined);
	});
});

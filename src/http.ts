/// <reference lib="dom" preserve="true" />
// This file uses browser globals. The reference pulls the DOM lib in for
// THIS file whatever `lib` the consumer configured, so a Node app
// typechecking against our sources does not trip over `window` —
// `types: "./src/index.ts"` means every consumer reads them.
/**
 * `HttpClient` — a small typed wrapper over `fetch` so call sites read
 * `await http.get<User>("/auth/me")` instead of hand-rolling headers,
 * `res.json()`, and status checks.
 *
 * - Auto JSON: a plain-object/array body is `JSON.stringify`-d with a
 *   `Content-Type: application/json` header; a JSON response is parsed.
 *   `FormData`/`Blob`/`URLSearchParams`/`string`/binary bodies pass through
 *   untouched.
 * - Bearer auth: a `token` (string or getter, read fresh per request) is sent
 *   as `Authorization: Bearer …` unless the caller set the header themselves.
 * - Errors: a non-2xx response rejects with an `errors.E_AURORA_HTTP_REQUEST_FAILED` carrying the
 *   status, the `Response`, and the parsed body.
 *
 * Node-free and isomorphic — uses the global `fetch` (browsers, Node 18+,
 * Workers, Bun, Deno). Part of the client barrel.
 */

import { E_AURORA_HTTP_REQUEST_FAILED, E_AURORA_NO_BROWSER } from "./errors.js";
import { fileNameFrom, fileNameFromUrl, saveFile } from "./files.js";
import { type ReadSignal, signal } from "./reactive.js";
import {
	carriesOwnAuthority,
	isCrossOriginRequest,
	isSameBaseOrigin,
} from "./requestOrigin.js";
import {
	type FormRequest,
	isMeasurable,
	sendForm,
	sendMeasured,
	type UploadFields,
} from "./upload.js";
import { type XsrfOptions, xsrfHeaderFor } from "./xsrf.js";

export interface HttpClientOptions extends XsrfOptions {
	/** Prepended to every request URL, unless the URL is already absolute. */
	baseURL?: string;
	/** Headers merged into every request. */
	headers?: Record<string, string>;
	/**
	 * Bearer token sent as `Authorization: Bearer <token>`. A getter is read
	 * fresh on each request (so a rotated/late-set token is always current);
	 * a `null`/`undefined` result omits the header.
	 */
	token?: string | null | (() => string | null | undefined);
	/** Default `credentials` mode (e.g. `"include"` to send cookies). */
	credentials?: RequestCredentials;
	/**
	 * Allow default bearer/default Authorization headers to be sent to absolute
	 * cross-origin URLs. Default `false`: same-origin API clients should not leak
	 * credentials if an untrusted value becomes the request URL. Per-request
	 * `headers.Authorization` is still treated as explicit caller intent.
	 */
	allowCrossOriginAuth?: boolean;
	/**
	 * Default timeout in ms — the request is aborted (rejecting with a
	 * `TimeoutError`) if it doesn't settle in time. Combined with a per-request
	 * `signal`, whichever fires first wins.
	 */
	timeout?: number;
}

export interface HttpRequestOptions<T = unknown> {
	/** Query params appended to the URL. `null`/`undefined` values are skipped. */
	query?: Record<string, string | number | boolean | null | undefined>;
	/** Extra headers for this request (override the client defaults). */
	headers?: Record<string, string>;
	/** Per-request bearer token override (`null` to force-omit). */
	token?: string | null;
	/**
	 * Turn the automatic `X-XSRF-TOKEN` header off for this request. Rarely
	 * needed: it is already a no-op cross-origin, outside a browser, and when
	 * the cookie is absent.
	 */
	xsrf?: boolean;
	/** Abort signal — abort it to cancel the request (e.g. on unmount / new keystroke). */
	signal?: AbortSignal;
	/** Per-request timeout in ms (overrides the client default). Aborts with a `TimeoutError`. */
	timeout?: number;
	/** `credentials` mode for this request. */
	credentials?: RequestCredentials;
	/**
	 * Per-request override for sending managed auth headers to cross-origin
	 * absolute URLs. Default inherits the client option (`false` by default).
	 */
	allowCrossOriginAuth?: boolean;
	/**
	 * Runtime validator/mapper for the parsed body. When provided, the return
	 * type is whatever it returns — no unchecked cast. When omitted, the parsed
	 * body is returned as `T` (an UNCHECKED assertion of the response shape).
	 */
	parse?: (raw: unknown) => T;
	/**
	 * `false`: do not tell the `onUnauthorized` of `createApi()` when this
	 * request is refused. For a sign-in form, whose 401 is about the password.
	 */
	onUnauthorized?: false;
	/**
	 * Told how much of the body was sent, from 0 to 1, as it goes; 1 comes once,
	 * last. The request then leaves through `XMLHttpRequest`, since `fetch` does
	 * not say it, and otherwise behaves the same. To another origin, the browser
	 * always asks first (a CORS preflight).
	 *
	 * Ignored, and never called, where nothing can be measured: outside a
	 * browser, with `credentials: "omit"`, for a `ReadableStream`, and without a
	 * body.
	 */
	onUploadProgress?: (fraction: number) => void;
}

export interface HttpUploadOptions<T = unknown> extends HttpRequestOptions<T> {
	/** Default `POST`. */
	method?: "POST" | "PUT" | "PATCH";
}

/** An upload under way: the promise of its answer, and what to show meanwhile. */
export interface Upload<T> extends Promise<T> {
	/**
	 * How much was sent, from 0 to 1. Goes from 0 to 1 at once where the runtime
	 * cannot measure it (outside a browser, or with `credentials: "omit"`).
	 */
	readonly progress: ReadSignal<number>;
	/** Give up: the promise rejects with an `AbortError` (see `isAbortError`). */
	abort(): void;
}

export interface HttpBlobOptions extends Omit<HttpRequestOptions, "parse"> {
	/** Default `GET`. */
	method?: string;
	/** What to send, for an export asked with a `POST`. */
	body?: unknown;
}

/** A file the server sent. */
export interface ReceivedFile {
	readonly blob: Blob;
	/** Its media type, `""` when the server gave none. */
	readonly type: string;
	/**
	 * Its name in `Content-Disposition`, or `null`. Another origin has to expose
	 * that header (`Access-Control-Expose-Headers`) for the page to read it.
	 */
	readonly name: string | null;
}

export interface HttpDownloadOptions extends HttpBlobOptions {
	/** The name to save under when the server gives none. */
	filename?: string;
}

/** What {@link HttpClient.track} knows of a request. */
export interface TrackedRequest {
	/** Does it leave the client's own origin, without its credentials? */
	readonly foreign: boolean;
	/** The caller asked that a refusal not be told. */
	readonly quiet: boolean;
}

/** Where a request goes and with what headers, however it is then sent. */
interface PreparedRequest {
	readonly url: string;
	readonly headers: Record<string, string>;
	readonly credentials: RequestCredentials | undefined;
	readonly timeout: number | undefined;
	readonly foreign: boolean;
}

/**
 * Type guard for `errors.E_AURORA_HTTP_REQUEST_FAILED`, the error a non-2xx
 * response rejects with — clean `catch` narrowing without a cast.
 */
export function isHttpError(
	value: unknown,
): value is E_AURORA_HTTP_REQUEST_FAILED {
	return value instanceof E_AURORA_HTTP_REQUEST_FAILED;
}

/**
 * Whether `value` is an aborted/timed-out request error — an `AbortError`
 * (cancelled via a `signal`) or a `TimeoutError` (the `timeout` option fired).
 * Use it to silently ignore cancellations (e.g. a superseded search request).
 */
export function isAbortError(value: unknown): boolean {
	const name =
		value instanceof Error
			? value.name
			: typeof DOMException !== "undefined" && value instanceof DOMException
				? value.name
				: undefined;
	return name === "AbortError" || name === "TimeoutError";
}

/**
 * Outcome of a non-throwing request via {@link HttpClient.attempt}: a
 * discriminated union a form submit can branch on (`if (r.ok)`) instead of
 * wrapping every call in try/catch.
 */
export type HttpResult<T> =
	| { ok: true; data: T; error: null }
	| { ok: false; data: null; error: E_AURORA_HTTP_REQUEST_FAILED };

/** Whether `body` should be JSON-encoded (vs. passed to `fetch` untouched). */
function isBodyInit(body: unknown): body is BodyInit {
	if (body === null || typeof body !== "object") {
		return typeof body === "string";
	}
	if (
		body instanceof FormData ||
		body instanceof Blob ||
		body instanceof URLSearchParams ||
		body instanceof ArrayBuffer ||
		ArrayBuffer.isView(body)
	) {
		return true;
	}
	return isStream(body);
}

function isStream(body: unknown): body is ReadableStream {
	return (
		typeof ReadableStream !== "undefined" && body instanceof ReadableStream
	);
}

/** Case-insensitive header presence check. */
function hasHeader(headers: Record<string, string>, name: string): boolean {
	const lower = name.toLowerCase();
	for (const key of Object.keys(headers)) {
		if (key.toLowerCase() === lower) return true;
	}
	return false;
}

/** Delete every case variant of a header from a plain header record. */
function deleteHeader(headers: Record<string, string>, name: string): void {
	const lower = name.toLowerCase();
	for (const key of Object.keys(headers)) {
		if (key.toLowerCase() === lower) delete headers[key];
	}
}

/** Merge abort signals into one (whichever fires first wins). `undefined` if none. */
function combineSignals(
	signals: ReadonlyArray<AbortSignal | undefined>,
): AbortSignal | undefined {
	const present = signals.filter((s): s is AbortSignal => s !== undefined);
	if (present.length <= 1) return present[0];
	if (typeof AbortSignal.any === "function") return AbortSignal.any(present);
	// Fallback for runtimes without AbortSignal.any.
	const controller = new AbortController();
	for (const signal of present) {
		if (signal.aborted) {
			controller.abort(signal.reason);
			break;
		}
		signal.addEventListener("abort", () => controller.abort(signal.reason), {
			once: true,
		});
	}
	return controller.signal;
}

/** `application/json`, and the types written in it: `application/problem+json`. */
const JSON_TYPE = /(?:application\/|\+)json\s*(?:[;,]|$)/i;

/** Parse a response by content-type; `null` for empty / no-content bodies. */
async function parseBody(response: Response): Promise<unknown> {
	if (response.status === 204 || response.status === 205) return null;
	const type = response.headers.get("content-type") ?? "";
	const text = await response.text();
	if (text === "") return null;
	if (JSON_TYPE.test(type)) return JSON.parse(text);
	return text;
}

async function refusal(
	response: Response,
): Promise<E_AURORA_HTTP_REQUEST_FAILED> {
	return new E_AURORA_HTTP_REQUEST_FAILED(response, await parseBody(response));
}

/** The parsed body of a 2xx; anything else throws. */
async function readAnswer<T>(
	response: Response,
	parse: ((raw: unknown) => T) | undefined,
): Promise<T> {
	if (!response.ok) throw await refusal(response);
	const data = await parseBody(response);
	// `parse` validates at runtime; without it, `T` is the caller's
	// unchecked assertion of the response shape (the usual HTTP boundary).
	// NAMED CAST: the HTTP boundary. Without `parse`, `T` is the caller's
	// own claim about the response shape, which nothing here can check.
	return parse ? parse(data) : (data as T);
}

export class HttpClient {
	readonly #baseURL: string;
	readonly #headers: Record<string, string>;
	readonly #token?: string | null | (() => string | null | undefined);
	readonly #credentials?: RequestCredentials;
	readonly #timeout?: number;
	readonly #allowCrossOriginAuth: boolean;
	readonly #xsrf: XsrfOptions;

	constructor(options: HttpClientOptions = {}) {
		this.#baseURL = options.baseURL ?? "";
		this.#headers = { ...options.headers };
		this.#token = options.token;
		this.#credentials = options.credentials;
		this.#timeout = options.timeout;
		this.#allowCrossOriginAuth = options.allowCrossOriginAuth ?? false;
		this.#xsrf = {
			xsrf: options.xsrf,
			xsrfCookieName: options.xsrfCookieName,
			xsrfHeaderName: options.xsrfHeaderName,
		};
	}

	/** Set a default header for every subsequent request (case-insensitive replace). Chainable. */
	setHeader(name: string, value: string): this {
		this.#deleteHeader(name);
		this.#headers[name] = value;
		return this;
	}

	/** Merge several default headers at once. Chainable. */
	setHeaders(headers: Record<string, string>): this {
		for (const [name, value] of Object.entries(headers)) {
			this.setHeader(name, value);
		}
		return this;
	}

	/** Remove a default header (case-insensitive). Chainable. */
	removeHeader(name: string): this {
		this.#deleteHeader(name);
		return this;
	}

	/** A copy of the current default headers. */
	getHeaders(): Record<string, string> {
		return { ...this.#headers };
	}

	#deleteHeader(name: string): void {
		const lower = name.toLowerCase();
		for (const key of Object.keys(this.#headers)) {
			if (key.toLowerCase() === lower) delete this.#headers[key];
		}
	}

	get<T>(url: string, options?: HttpRequestOptions<T>): Promise<T> {
		return this.#request("GET", url, undefined, options);
	}

	delete<T>(url: string, options?: HttpRequestOptions<T>): Promise<T> {
		return this.#request("DELETE", url, undefined, options);
	}

	post<T>(
		url: string,
		body?: unknown,
		options?: HttpRequestOptions<T>,
	): Promise<T> {
		return this.#request("POST", url, body, options);
	}

	put<T>(
		url: string,
		body?: unknown,
		options?: HttpRequestOptions<T>,
	): Promise<T> {
		return this.#request("PUT", url, body, options);
	}

	patch<T>(
		url: string,
		body?: unknown,
		options?: HttpRequestOptions<T>,
	): Promise<T> {
		return this.#request("PATCH", url, body, options);
	}

	/**
	 * Send files, with their fields: `{ file, kind: "invoice" }`. Give a list for
	 * several files under one name; `null` and `undefined` are left out. A
	 * `FormData` is sent as it is.
	 *
	 *     const sending = api.upload("/documents", { file })
	 *     sending.progress()          // 0 to 1
	 *     sending.abort()
	 *     const saved = await sending
	 */
	upload<T>(
		url: string,
		fields: UploadFields | FormData,
		options: HttpUploadOptions<T> = {},
	): Upload<T> {
		const progress = signal(0);
		const giveUp = new AbortController();
		// Async, so that a `token` that throws rejects as it does for `post`.
		const send = async (): Promise<T> => {
			const request = this.#prepare(url, options);
			// The browser writes this one, with the boundary it chose.
			deleteHeader(request.headers, "content-type");
			const form: FormRequest = {
				...request,
				method: options.method ?? "POST",
				fields,
				signal: options.signal,
				onProgress: options.onUploadProgress,
			};
			return this.#tracked(request, options, () =>
				sendForm(form, progress, giveUp, (response) =>
					readAnswer(response, options.parse),
				),
			);
		};
		return Object.assign(send(), { progress, abort: () => giveUp.abort() });
	}

	/**
	 * Fetch a file: its bytes, its type, and the name the server gives it. To show
	 * it (`URL.createObjectURL(file.blob)`) or read it; `download` saves it.
	 */
	async blob(
		url: string,
		options: HttpBlobOptions = {},
	): Promise<ReceivedFile> {
		const { method = "GET", body, ...rest } = options;
		const request = this.#prepare(url, rest);
		return this.#tracked(request, rest, async () => {
			const response = await this.#fetch(method, request, body, rest);
			if (!response.ok) throw await refusal(response);
			const blob = await response.blob();
			return {
				blob,
				type: blob.type,
				name: fileNameFrom(response.headers.get("content-disposition")),
			};
		});
	}

	/**
	 * Fetch a file and save it on the person's device, under the server's name for
	 * it, else `filename`, else the end of the URL. A refusal rejects: the page stays where it is, where a
	 * link would have replaced it with the error.
	 */
	async download(
		url: string,
		options: HttpDownloadOptions = {},
	): Promise<void> {
		if (typeof document === "undefined") {
			throw new E_AURORA_NO_BROWSER(["download()"]);
		}
		const { filename, ...rest } = options;
		const file = await this.blob(url, rest);
		saveFile(file.name ?? filename ?? fileNameFromUrl(url), file.blob);
	}

	/** Send a request and return the raw `Response` (no parsing, no throw on non-2xx). */
	raw(
		method: string,
		url: string,
		body?: unknown,
		options: HttpRequestOptions = {},
	): Promise<Response> {
		return this.#send(method, url, body, options);
	}

	/**
	 * Run a request without throwing on a non-2xx response: returns a
	 * discriminated {@link HttpResult} so a form submit can branch
	 * (`if (r.ok) … else r.error.data`) instead of wrapping each call in
	 * try/catch. Genuine transport failures (offline, DNS) still reject —
	 * they're exceptional, not an HTTP error.
	 *
	 * ```js
	 * const r = await api.attempt(api.post('/auth/login', creds))
	 * if (r.ok) user(r.data)
	 * else fieldErrors(r.error.data)   // error.data = parsed 4xx body
	 * ```
	 */
	async attempt<T>(request: Promise<T>): Promise<HttpResult<T>> {
		try {
			return { ok: true, data: await request, error: null };
		} catch (error) {
			if (error instanceof E_AURORA_HTTP_REQUEST_FAILED) {
				return { ok: false, data: null, error };
			}
			throw error;
		}
	}

	/**
	 * Derive a new client with merged defaults (e.g. a scope that adds a token).
	 *
	 * The inherited credentials — the token, an `Authorization` /
	 * `Proxy-Authorization` header, an XSRF header — stay behind when the new
	 * `baseURL` is on another origin: they were issued for this client's, and
	 * the child's requests to its own baseURL look same-origin to the
	 * per-request check. Pass them in `options`, or set `allowCrossOriginAuth`,
	 * to send them there on purpose. `token: null` means no token.
	 */
	extend(options: HttpClientOptions): HttpClient {
		return new HttpClient(this.derive(options).options);
	}

	/**
	 * @internal The options of {@link extend}, and whether what belongs to this
	 * client's session may go with them.
	 */
	protected derive(options: HttpClientOptions): {
		options: HttpClientOptions;
		keepCredentials: boolean;
	} {
		const baseURL = options.baseURL ?? this.#baseURL;
		const keepCredentials =
			options.allowCrossOriginAuth === true ||
			isSameBaseOrigin(this.#baseURL, baseURL);
		const inherited = { ...this.#headers };
		if (!keepCredentials) {
			for (const name of [
				"authorization",
				"proxy-authorization",
				"x-xsrf-token",
				"x-csrf-token",
				this.#xsrf.xsrfHeaderName ?? "",
			]) {
				if (name !== "") deleteHeader(inherited, name);
			}
		}
		const inheritedToken = keepCredentials ? this.#token : undefined;
		const derived: HttpClientOptions = {
			baseURL,
			headers: { ...inherited, ...options.headers },
			token: options.token !== undefined ? options.token : inheritedToken,
			credentials: options.credentials ?? this.#credentials,
			timeout: options.timeout ?? this.#timeout,
			allowCrossOriginAuth:
				options.allowCrossOriginAuth ?? this.#allowCrossOriginAuth,
			xsrf: options.xsrf ?? this.#xsrf.xsrf,
			xsrfCookieName: options.xsrfCookieName ?? this.#xsrf.xsrfCookieName,
			xsrfHeaderName: options.xsrfHeaderName ?? this.#xsrf.xsrfHeaderName,
		};
		return { options: derived, keepCredentials };
	}

	/**
	 * @internal Every request whose failure rejects goes through here: what
	 * `createApi()` adds to know of a refusal.
	 */
	protected track<T>(
		_request: TrackedRequest,
		send: () => Promise<T>,
	): Promise<T> {
		return send();
	}

	#tracked<T>(
		request: PreparedRequest,
		options: HttpRequestOptions<never> | HttpRequestOptions<T>,
		send: () => Promise<T>,
	): Promise<T> {
		const quiet = options.onUnauthorized === false;
		return this.track({ foreign: request.foreign, quiet }, send);
	}

	#resolveToken(override?: string | null): string | null | undefined {
		if (override !== undefined) return override;
		return typeof this.#token === "function" ? this.#token() : this.#token;
	}

	#buildUrl(url: string, query?: HttpRequestOptions["query"]): string {
		// A URL that names its own host is already complete — and that is more
		// than "starts with a scheme": `//host/x` names one too, and prefixing the
		// baseURL to it would send the request somewhere neither the caller nor
		// the client meant.
		const base = carriesOwnAuthority(url) ? url : this.#baseURL + url;
		if (!query) return base;
		const params = new URLSearchParams();
		for (const [key, value] of Object.entries(query)) {
			if (value !== null && value !== undefined)
				params.append(key, String(value));
		}
		const qs = params.toString();
		if (qs === "") return base;
		// Before the fragment, not after it. Appended at the end, `/items#tab`
		// became `/items#tab?q=x` — the whole query swallowed by the fragment,
		// which is never sent to the server, so the parameters silently did
		// nothing. Split here rather than round-tripping through `URL`, which
		// would absolutise and normalise a relative URL the caller wrote.
		const hash = base.indexOf("#");
		const head = hash === -1 ? base : base.slice(0, hash);
		const fragment = hash === -1 ? "" : base.slice(hash);
		return `${head}${head.includes("?") ? "&" : "?"}${qs}${fragment}`;
	}

	async #send(
		method: string,
		url: string,
		body: unknown,
		options: HttpRequestOptions,
	): Promise<Response> {
		return this.#fetch(method, this.#prepare(url, options), body, options);
	}

	#prepare(
		url: string,
		options: Omit<HttpRequestOptions, "parse">,
	): PreparedRequest {
		const finalUrl = this.#buildUrl(url, options.query);
		const crossOrigin = isCrossOriginRequest(finalUrl, this.#baseURL);
		const allowCrossOriginAuth =
			options.allowCrossOriginAuth ?? this.#allowCrossOriginAuth;
		const explicitRequestAuth =
			options.headers !== undefined &&
			hasHeader(options.headers, "authorization");
		const headers: Record<string, string> = {
			...this.#headers,
			...options.headers,
		};
		if (
			crossOrigin &&
			!allowCrossOriginAuth &&
			!explicitRequestAuth &&
			hasHeader(this.#headers, "authorization")
		) {
			deleteHeader(headers, "authorization");
		}
		const token = this.#resolveToken(options.token);
		if (
			token != null &&
			!hasHeader(headers, "authorization") &&
			(!crossOrigin || allowCrossOriginAuth)
		) {
			headers.Authorization = `Bearer ${token}`;
		}

		// The client's half of the signed double-submit check. Same-origin only,
		// and never over a header the caller set: an explicit value is intent.
		const xsrf = xsrfHeaderFor(finalUrl, {
			...this.#xsrf,
			xsrf: options.xsrf ?? this.#xsrf.xsrf,
		});
		if (xsrf !== undefined) {
			for (const [name, value] of Object.entries(xsrf)) {
				if (!hasHeader(headers, name)) headers[name] = value;
			}
		}

		return {
			url: finalUrl,
			headers,
			credentials: options.credentials ?? this.#credentials,
			timeout: options.timeout ?? this.#timeout,
			foreign: crossOrigin && !allowCrossOriginAuth,
		};
	}

	#fetch(
		method: string,
		{ url, headers, credentials, timeout }: PreparedRequest,
		body: unknown,
		options: Pick<HttpRequestOptions, "signal" | "onUploadProgress">,
	): Promise<Response> {
		let payload: BodyInit | undefined;
		if (body !== undefined && body !== null) {
			if (isBodyInit(body)) {
				// Already a valid BodyInit (string / FormData / Blob / …).
				payload = body;
			} else {
				payload = JSON.stringify(body);
				if (!hasHeader(headers, "content-type")) {
					headers["Content-Type"] = "application/json";
				}
			}
		}

		const signal = combineSignals([
			options.signal,
			timeout !== undefined ? AbortSignal.timeout(timeout) : undefined,
		]);

		const report = options.onUploadProgress;
		if (
			report !== undefined &&
			payload !== undefined &&
			isMeasurable(credentials) &&
			!isStream(payload) &&
			// `fetch` refuses a body there, where `XMLHttpRequest` drops it.
			!/^(?:GET|HEAD)$/i.test(method)
		) {
			const request = { url, method, headers, credentials };
			return sendMeasured(request, payload, report, signal);
		}
		return fetch(url, { method, headers, body: payload, signal, credentials });
	}

	async #request<T>(
		method: string,
		url: string,
		body: unknown,
		options: HttpRequestOptions<T> = {},
	): Promise<T> {
		const request = this.#prepare(url, options);
		return this.#tracked(request, options, async () =>
			readAnswer(
				await this.#fetch(method, request, body, options),
				options.parse,
			),
		);
	}
}

/** Default same-origin client. Configure your own via `new HttpClient({ … })`. */
export const http = new HttpClient();

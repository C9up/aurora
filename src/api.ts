/// <reference lib="dom" preserve="true" />
/**
 * `@c9up/aurora/api`: the app's one client, and the services built on it.
 *
 *   // services/api.ts
 *   export const api = createApi({
 *     token: () => storage.get("token"),
 *     onUnauthorized: () => redirect("/login"),
 *   })
 *
 *   // services/clients.ts
 *   class ClientService extends Service {
 *     prefix = "client"
 *     list() { return this.call<Client[]>("list") }        // client.list
 *     setPhoto(id: string, file: File) {
 *       return this.api.upload(`/clients/${id}/photo`, { file })
 *     }
 *   }
 *   export const clients = new ClientService(api)
 *
 * An entry of its own: it needs `@c9up/comet` for RPC, which a page that makes
 * no call must not have to load.
 */

import type { TrackedRequest } from "./http.js";
import { HttpClient, type HttpClientOptions, isHttpError } from "./http.js";
import { createRpcClient, isRpcError, type RpcClient } from "./rpc.js";

/** The code ream's RPC router refuses a call with when nobody is signed in. */
const RPC_UNAUTHENTICATED = -32001;

export interface ApiOptions extends HttpClientOptions {
	/** Where RPC calls go, after `baseURL`. Default `/rpc`. */
	rpcUrl?: string;
	/**
	 * The session is over: clear what the page kept of it, go to the sign-in
	 * page. Called once for requests refused together, before the caller gets the
	 * error, which it still does.
	 *
	 * Not called for a refused right (403), for another origin's 401, nor for a
	 * request made with `onUnauthorized: false`, nor for `raw()`.
	 */
	onUnauthorized?: (error: unknown) => void;
	/**
	 * Does this error say that nobody is signed in? By default an HTTP 401, or
	 * the RPC code -32001, which is what ream answers. Give your own if your RPC
	 * handlers throw other codes, or use that one for something else.
	 */
	isUnauthorized?: (error: unknown) => boolean;
}

export interface ApiCallOptions<T = unknown> {
	/**
	 * Check the result and type it. Without it, `T` is the caller's claim, which
	 * nothing checks.
	 */
	parse?: (data: unknown) => T;
	/** Abort it to cancel the call. */
	signal?: AbortSignal;
	/** `false`: this call's refusal is not about the session (a sign-in). */
	onUnauthorized?: false;
}

function isRefused(error: unknown): boolean {
	return isHttpError(error)
		? error.status === 401
		: isRpcError(error) && error.code === RPC_UNAUTHENTICATED;
}

/** Tells once that a session is over. Shared by a client and what extends it. */
class SessionWatch {
	readonly #tell: ((error: unknown) => void) | undefined;
	readonly #isOver: (error: unknown) => boolean;
	/**
	 * Which session requests leave under. The first refusal ends it, so those of
	 * the requests that had left before it are not news.
	 */
	#session = 0;

	constructor({ onUnauthorized, isUnauthorized = isRefused }: ApiOptions) {
		this.#tell = onUnauthorized;
		this.#isOver = isUnauthorized;
	}

	async follow<T>(send: () => Promise<T>): Promise<T> {
		const session = this.#session;
		try {
			return await send();
		} catch (error) {
			if (session === this.#session && this.#says(error)) {
				this.#session++;
				this.#report(error);
			}
			throw error;
		}
	}

	/** The same watch, but for what `options` gives. */
	with({
		onUnauthorized = this.#tell,
		isUnauthorized = this.#isOver,
	}: ApiOptions): SessionWatch {
		if (onUnauthorized === this.#tell && isUnauthorized === this.#isOver) {
			return this;
		}
		return new SessionWatch({ onUnauthorized, isUnauthorized });
	}

	#says(error: unknown): boolean {
		try {
			return this.#isOver(error);
		} catch (failure) {
			console.error("[aurora] isUnauthorized failed:", failure);
			return false;
		}
	}

	#report(error: unknown): void {
		try {
			this.#tell?.(error);
		} catch (failure) {
			// The caller is owed the refusal, not what telling it broke.
			console.error("[aurora] onUnauthorized failed:", failure);
		}
	}
}

/**
 * An {@link HttpClient} that also makes RPC calls, and knows when the session is
 * over. Made by {@link createApi}.
 */
export class Api extends HttpClient {
	readonly #rpc: RpcClient;
	readonly #rpcUrl: string;
	readonly #watch: SessionWatch;

	constructor(options: ApiOptions = {}, watch = new SessionWatch(options)) {
		super(options);
		this.#rpcUrl = options.rpcUrl ?? "/rpc";
		this.#watch = watch;
		this.#rpc = createRpcClient({
			url: this.#rpcUrl,
			http: this,
			// `call` follows it, and knows if it is to be told.
			onUnauthorized: false,
		});
	}

	/** Call an RPC method: `api.call<Client[]>("client.list", { page: 1 })`. */
	call<T = unknown>(
		method: string,
		params?: unknown,
		options: ApiCallOptions<T> = {},
	): Promise<T> {
		const { parse, signal } = options;
		const send = async (): Promise<T> => {
			const result = await this.#rpc.call(method, params, { signal });
			// NAMED CAST: the RPC boundary, as `HttpClient.get` has it. Without
			// `parse`, `T` is the caller's own claim about the result.
			return parse ? parse(result) : (result as T);
		};
		return options.onUnauthorized === false ? send() : this.#watch.follow(send);
	}

	/** Send an RPC notification: nothing comes back but a failure to send it. */
	notify(
		method: string,
		params?: unknown,
		options: { signal?: AbortSignal } = {},
	): Promise<void> {
		return this.#watch.follow(() => this.#rpc.notify(method, params, options));
	}

	/**
	 * See {@link HttpClient.extend}. On the same origin, the session is the same
	 * one: `onUnauthorized` and `isUnauthorized` are inherited, each unless given.
	 */
	override extend(options: ApiOptions): Api {
		const derived = this.derive(options);
		const next: ApiOptions = {
			rpcUrl: this.#rpcUrl,
			...options,
			...derived.options,
		};
		return new Api(
			next,
			derived.keepCredentials
				? this.#watch.with(options)
				: new SessionWatch(options),
		);
	}

	/** @internal */
	protected override track<T>(
		request: TrackedRequest,
		send: () => Promise<T>,
	): Promise<T> {
		return request.quiet || request.foreign ? send() : this.#watch.follow(send);
	}
}

/**
 * The app's client: the verbs of {@link HttpClient}, uploads and downloads, and
 * RPC calls, with one token, one set of headers and one answer to a session that
 * is over. Reads nothing until a request leaves, so a module the server loads
 * too can create it.
 */
export function createApi(options?: ApiOptions): Api {
	return new Api(options);
}

/**
 * What an app asks the server about one subject. Extend it, name its RPC prefix,
 * and write its methods; the verbs are on `this.api`.
 *
 * They are not on `this`: a service that has an `upload(file, kind)` of its own
 * would replace the one it calls.
 */
export abstract class Service {
	/** Put before each method name: `client` makes `call("list")` `client.list`. */
	protected readonly prefix: string = "";
	/** The client it was given. A test gives another. */
	protected readonly api: Api;

	constructor(api: Api) {
		this.api = api;
	}

	/** Call an RPC method of this service. */
	protected call<T = unknown>(
		method: string,
		params?: unknown,
		options?: ApiCallOptions<T>,
	): Promise<T> {
		return this.api.call<T>(this.#named(method), params, options);
	}

	/** Send an RPC notification of this service. */
	protected notify(
		method: string,
		params?: unknown,
		options?: { signal?: AbortSignal },
	): Promise<void> {
		return this.api.notify(this.#named(method), params, options);
	}

	#named(method: string): string {
		return this.prefix === "" ? method : `${this.prefix}.${method}`;
	}
}

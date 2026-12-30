/**
 * What to tell a person when a request failed, whether it was REST or RPC, and
 * whatever the server's way to say it. Neither function ever throws: they run
 * where something has already gone wrong.
 *
 * They read errors by their shape and not by class, so that this file, which
 * every page can load, does not bring the RPC client with it.
 */

import { E_AURORA_HTTP_REQUEST_FAILED } from "./errors.js";

/** JSON-RPC codes whose message is about the call, not for a person. */
const TECHNICAL_RPC_CODES = new Set([-32700, -32600, -32601, -32603]);

/**
 * The message to show: the first field's, else the server's, else `fallback`.
 *
 * Offline, a bug in the page, a crash of the server: these have no message meant
 * for a person, and give `fallback`. Without one, that is the word "Error": pages
 * are JavaScript, where nothing else tells that it was forgotten.
 */
export function errorMessage(error: unknown, fallback?: string): string {
	return (
		guarded(() => issuesOf(error).find((issue) => issue.message)?.message) ||
		guarded(() => serverMessage(error)) ||
		(text(fallback) ?? "Error")
	);
}

/**
 * The message of each field the server refused, the first one for each. Empty
 * when the failure is about something else.
 *
 *     .onFail((error) => f.setErrors(fieldErrors(error)))
 */
export function fieldErrors(error: unknown): Record<string, string> {
	const found: Record<string, string> = {};
	for (const { field, message } of guarded(() => issuesOf(error)) ?? []) {
		if (field && message && !Object.hasOwn(found, field)) {
			found[field] = message;
		}
	}
	return found;
}

/** A getter that throws, a proxy that was revoked: read as nothing. */
function guarded<T>(read: () => T): T | undefined {
	try {
		return read();
	} catch {
		return undefined;
	}
}

interface Issue {
	readonly field: string | undefined;
	readonly message: string | undefined;
}

/**
 * The refusals listed in the error: an RPC's `data` is the list, a REST body has
 * it under `errors`, where some servers write `{ field: message }` instead.
 */
function issuesOf(error: unknown): Issue[] {
	const data = dataOf(error);
	const list = Array.isArray(data) ? data : read(data, "errors");
	if (Array.isArray(list)) return list.map(toIssue);
	if (typeof list !== "object" || list === null) return [];
	return Object.entries(list).map(([field, message]) => ({
		field,
		message: text(Array.isArray(message) ? message[0] : message),
	}));
}

function toIssue(entry: unknown): Issue {
	// A refusal of the whole, already in words: `errors: ["The file is too large"]`.
	if (typeof entry === "string") {
		return { field: undefined, message: text(entry) };
	}
	// JSON:API: `{ detail | title, source: { pointer: "/data/attributes/email" } }`.
	const pointer = text(read(read(entry, "source"), "pointer"));
	return {
		field: text(read(entry, "field")) ?? pointer?.split("/").pop(),
		message:
			text(read(entry, "message")) ??
			text(read(entry, "detail")) ??
			text(read(entry, "title")),
	};
}

/**
 * What came with the error, if it is one a request gives. A crash's is for
 * whoever repairs it, not for a person.
 */
function dataOf(error: unknown): unknown {
	const meant =
		error instanceof E_AURORA_HTTP_REQUEST_FAILED
			? error.status !== 500
			: isRpcFailure(error) && !TECHNICAL_RPC_CODES.has(error.code);
	return meant ? read(error, "data") : undefined;
}

function serverMessage(error: unknown): string | undefined {
	if (error instanceof E_AURORA_HTTP_REQUEST_FAILED) {
		const data = dataOf(error);
		const refused = read(data, "error");
		return (
			text(read(refused, "message")) ??
			text(read(data, "message")) ??
			text(refused)
		);
	}
	if (!isRpcFailure(error) || TECHNICAL_RPC_CODES.has(error.code)) {
		return undefined;
	}
	// The words of the standard, for a refusal that says nothing more.
	return error.message === "Invalid params" ? undefined : text(error.message);
}

/** `RpcError` and `RpcRemoteError` of `@c9up/comet`, from any copy of it. */
function isRpcFailure(error: unknown): error is Error & { code: number } {
	return (
		error instanceof Error &&
		/^Rpc(Remote)?Error$/.test(error.name) &&
		typeof read(error, "code") === "number"
	);
}

function read(value: unknown, key: string): unknown {
	return typeof value === "object" && value !== null
		? Reflect.get(value, key)
		: undefined;
}

/** A text with something in it. */
function text(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

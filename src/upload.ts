/// <reference lib="dom" preserve="true" />
/**
 * How `HttpClient` measures what it sends: `upload()`, and `onUploadProgress`.
 *
 * Through `XMLHttpRequest`, because `fetch` does not say how much of a body has
 * been sent. Where there is none, or for `credentials: "omit"`, which it cannot
 * express, through `fetch`: the body goes out all the same, unmeasured.
 */

import { E_AURORA_UPLOAD_FIELD } from "./errors.js";
import type { Signal } from "./reactive.js";

type UploadScalar = Blob | string | number | boolean | null | undefined;

/** A field of an upload. `null` and `undefined` are left out. */
export type UploadValue = UploadScalar | FileList | readonly UploadScalar[];

/**
 * The fields of an upload, by name. A server that wants several files under one
 * name usually wants `"photos[]"`, as in a form.
 */
export type UploadFields = Readonly<Record<string, UploadValue>>;

interface MeasuredRequest {
	readonly url: string;
	readonly method: string;
	readonly headers: Readonly<Record<string, string>>;
	readonly credentials: RequestCredentials | undefined;
}

export interface FormRequest extends MeasuredRequest {
	readonly timeout: number | undefined;
	readonly signal: AbortSignal | undefined;
	readonly fields: UploadFields | FormData;
	readonly onProgress: ((fraction: number) => void) | undefined;
}

/** Can a request with these credentials be measured here? */
export function isMeasurable(
	credentials: RequestCredentials | undefined,
): boolean {
	return typeof XMLHttpRequest !== "undefined" && credentials !== "omit";
}

/**
 * Send the form and `read` its answer. The timeout and the signals cover both: a
 * body can stall once its headers are here.
 */
export async function sendForm<T>(
	request: FormRequest,
	progress: Signal<number>,
	giveUp: AbortController,
	read: (response: Response) => Promise<T>,
): Promise<T> {
	// One signal for the three ways to stop, let go of once it is over: the
	// caller's may live as long as the page.
	const outer = request.signal;
	const relay = (): void => giveUp.abort(outer?.reason);
	if (outer?.aborted) relay();
	else outer?.addEventListener("abort", relay);
	const timer =
		request.timeout === undefined
			? undefined
			: setTimeout(() => {
					giveUp.abort(
						new DOMException("The upload took too long", "TimeoutError"),
					);
				}, request.timeout);
	try {
		const form =
			request.fields instanceof FormData
				? request.fields
				: toFormData(request.fields);
		giveUp.signal.throwIfAborted();
		const response = isMeasurable(request.credentials)
			? await sendMeasured(
					request,
					form,
					(fraction) => {
						progress(fraction);
						request.onProgress?.(fraction);
					},
					giveUp.signal,
				)
			: await fetch(request.url, {
					method: request.method,
					headers: request.headers,
					credentials: request.credentials,
					body: form,
					signal: giveUp.signal,
				});
		progress(1);
		return await read(response);
	} finally {
		clearTimeout(timer);
		outer?.removeEventListener("abort", relay);
	}
}

/**
 * Send `body` as `fetch` would, and tell `report` how much of it went, from 0
 * to 1: 1 once, at the end, however the browser counted.
 */
export function sendMeasured(
	request: MeasuredRequest,
	body: XMLHttpRequestBodyInit,
	report: (fraction: number) => void,
	stop?: AbortSignal,
): Promise<Response> {
	return new Promise((resolve, reject) => {
		stop?.throwIfAborted();
		const xhr = new XMLHttpRequest();
		const onStop = (): void => xhr.abort();
		let reported = 0;
		const reach = (fraction: number): void => {
			if (fraction <= reported) return;
			reported = fraction;
			report(fraction);
		};
		xhr.upload.onprogress = ({ lengthComputable, loaded, total }) => {
			if (lengthComputable && total > 0) reach(loaded / total);
		};
		xhr.onload = () => {
			try {
				resolve(toResponse(xhr, request.url));
			} catch (error) {
				reject(error);
			}
			// After it: what `report` throws is not the request's failure.
			reach(1);
		};
		// What `fetch` rejects with: no answer, and no more said about it.
		xhr.onerror = () => reject(new TypeError("The upload could not be sent"));
		xhr.onabort = () => reject(stop?.reason);
		xhr.onloadend = () => stop?.removeEventListener("abort", onStop);
		xhr.open(request.method, request.url);
		// Bytes, and not text: the answer may be a file.
		xhr.responseType = "arraybuffer";
		xhr.withCredentials = request.credentials === "include";
		for (const [name, value] of Object.entries(request.headers)) {
			xhr.setRequestHeader(name, value);
		}
		stop?.addEventListener("abort", onStop);
		xhr.send(inBlob(body));
	});
}

/**
 * Bytes and text, as a `Blob`. Chromium says nothing of a body held in memory
 * until all of it went: the bar would jump from 0 to 1.
 */
function inBlob(body: XMLHttpRequestBodyInit): XMLHttpRequestBodyInit {
	if (typeof body === "string") {
		return new Blob([body], { type: "text/plain;charset=UTF-8" });
	}
	return body instanceof ArrayBuffer || ArrayBuffer.isView(body)
		? new Blob([body])
		: body;
}

/** The answer as `fetch` would have given it, so that one code reads both. */
function toResponse(xhr: XMLHttpRequest, url: string): Response {
	const headers = new Headers();
	for (const line of xhr.getAllResponseHeaders().split("\r\n")) {
		const colon = line.indexOf(":");
		if (colon > 0) headers.append(line.slice(0, colon), line.slice(colon + 1));
	}
	const empty = xhr.status === 204 || xhr.status === 205 || xhr.status === 304;
	const body: ArrayBuffer = xhr.response;
	const response = new Response(empty ? null : body, {
		status: xhr.status,
		statusText: xhr.statusText,
		headers,
	});
	// Read-only on a `Response` made by hand, and errors show it.
	Object.defineProperty(response, "url", { value: xhr.responseURL || url });
	return response;
}

function toFormData(fields: UploadFields): FormData {
	const form = new FormData();
	for (const [name, value] of Object.entries(fields)) {
		const values: Iterable<unknown> = isList(value) ? value : [value];
		for (const item of values) append(form, name, item);
	}
	return form;
}

function isList(
	value: UploadValue,
): value is FileList | readonly UploadScalar[] {
	return (
		typeof value === "object" &&
		value !== null &&
		!(value instanceof Blob) &&
		Symbol.iterator in value
	);
}

/** `value` is checked: a page written in JavaScript has no type to stop it. */
function append(form: FormData, name: string, value: unknown): void {
	if (value === null || value === undefined) return;
	if (value instanceof Blob) form.append(name, value);
	else if (typeof value === "object" || typeof value === "function") {
		// It would go out as "[object Object]".
		throw new E_AURORA_UPLOAD_FIELD([name]);
	} else form.append(name, String(value));
}

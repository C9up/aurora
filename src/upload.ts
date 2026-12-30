/// <reference lib="dom" preserve="true" />
/**
 * How `HttpClient.upload()` sends a form.
 *
 * Through `XMLHttpRequest`, because `fetch` does not say how much of a body has
 * been sent. Where there is none, or for `credentials: "omit"`, which it cannot
 * express, through `fetch`: the form goes out all the same, unmeasured.
 */

import { E_AURORA_UPLOAD_FIELD } from "./errors.js";
import { type ReadSignal, type Signal, signal } from "./reactive.js";

type UploadScalar = Blob | string | number | boolean | null | undefined;

/** A field of an upload. `null` and `undefined` are left out. */
export type UploadValue = UploadScalar | FileList | readonly UploadScalar[];

/**
 * The fields of an upload, by name. A server that wants several files under one
 * name usually wants `"photos[]"`, as in a form.
 */
export type UploadFields = Readonly<Record<string, UploadValue>>;

export interface FormRequest {
	readonly url: string;
	readonly method: string;
	readonly headers: Readonly<Record<string, string>>;
	readonly credentials: RequestCredentials | undefined;
	readonly timeout: number | undefined;
	readonly signal: AbortSignal | undefined;
	readonly fields: UploadFields | FormData;
}

export interface SendingForm {
	readonly response: Promise<Response>;
	readonly progress: ReadSignal<number>;
	readonly abort: () => void;
}

export function sendForm(request: FormRequest): SendingForm {
	const progress = signal(0);
	const giveUp = new AbortController();
	return {
		response: send(request, progress, giveUp),
		progress,
		abort: () => giveUp.abort(),
	};
}

async function send(
	request: FormRequest,
	progress: Signal<number>,
	giveUp: AbortController,
): Promise<Response> {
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
		const response =
			typeof XMLHttpRequest === "undefined" || request.credentials === "omit"
				? await fetch(request.url, {
						method: request.method,
						headers: request.headers,
						credentials: request.credentials,
						body: form,
						signal: giveUp.signal,
					})
				: await sendMeasured(request, form, progress, giveUp.signal);
		progress(1);
		return response;
	} finally {
		clearTimeout(timer);
		outer?.removeEventListener("abort", relay);
	}
}

function sendMeasured(
	request: FormRequest,
	form: FormData,
	progress: Signal<number>,
	stop: AbortSignal,
): Promise<Response> {
	return new Promise((resolve, reject) => {
		const xhr = new XMLHttpRequest();
		const onStop = (): void => xhr.abort();
		xhr.upload.onprogress = ({ lengthComputable, loaded, total }) => {
			if (lengthComputable && total > 0) progress(loaded / total);
		};
		xhr.onload = () => {
			try {
				resolve(toResponse(xhr, request.url));
			} catch (error) {
				reject(error);
			}
		};
		// What `fetch` rejects with: no answer, and no more said about it.
		xhr.onerror = () => reject(new TypeError("The upload could not be sent"));
		xhr.onabort = () => reject(stop.reason);
		xhr.onloadend = () => stop.removeEventListener("abort", onStop);
		xhr.open(request.method, request.url);
		xhr.withCredentials = request.credentials === "include";
		for (const [name, value] of Object.entries(request.headers)) {
			xhr.setRequestHeader(name, value);
		}
		stop.addEventListener("abort", onStop);
		xhr.send(form);
	});
}

/** The answer as `fetch` would have given it, so that one code reads both. */
function toResponse(xhr: XMLHttpRequest, url: string): Response {
	const headers = new Headers();
	for (const line of xhr.getAllResponseHeaders().split("\r\n")) {
		const colon = line.indexOf(":");
		if (colon > 0) headers.append(line.slice(0, colon), line.slice(colon + 1));
	}
	const empty = xhr.status === 204 || xhr.status === 205 || xhr.status === 304;
	const response = new Response(empty ? null : xhr.responseText, {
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

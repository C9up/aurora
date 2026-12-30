import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	command,
	HttpClient,
	isAbortError,
	isHttpError,
} from "../../src/index.js";

/** The part of `XMLHttpRequest` that `upload` uses, driven by the test. */
class FakeXhr {
	static sent: FakeXhr[] = [];
	upload: { onprogress?: (event: object) => void } = {};
	onload?: () => void;
	onerror?: () => void;
	onabort?: () => void;
	onloadend?: () => void;
	withCredentials = false;
	status = 0;
	statusText = "";
	responseType = "";
	response = new ArrayBuffer(0);
	responseURL = "";
	headers: Record<string, string> = {};
	method = "";
	url = "";
	body: unknown;
	open(method: string, url: string) {
		this.method = method;
		this.url = url;
	}
	setRequestHeader(name: string, value: string) {
		this.headers[name.toLowerCase()] = value;
	}
	getAllResponseHeaders() {
		return "content-type: application/json\r\n";
	}
	send(body: unknown) {
		this.body = body;
		FakeXhr.sent.push(this);
	}
	abort() {
		this.onabort?.();
		this.onloadend?.();
	}
	answer(status: number, data?: unknown) {
		this.status = status;
		const text = data === undefined ? "" : JSON.stringify(data);
		this.response = new Uint8Array(new TextEncoder().encode(text)).buffer;
		this.onload?.();
		this.onloadend?.();
	}
}

async function sentXhr(): Promise<FakeXhr> {
	return vi.waitFor(() => {
		const xhr = FakeXhr.sent.at(-1);
		if (!xhr) throw new Error("nothing sent yet");
		return xhr;
	});
}

describe("aurora > http > upload", () => {
	const file = new File(["x"], "a.txt");

	beforeEach(() => {
		FakeXhr.sent = [];
		vi.stubGlobal("XMLHttpRequest", FakeXhr);
	});
	afterEach(() => {
		vi.unstubAllGlobals();
		vi.useRealTimers();
	});

	it("builds the form, with the client's headers but not its content type", async () => {
		const client = new HttpClient({
			baseURL: "/api",
			token: () => "t1",
			headers: { "Content-Type": "application/json", "x-app": "1" },
		});
		const sending = client.upload<{ id: number }>("/documents", {
			file,
			"photos[]": [file, null, file],
			kind: "invoice",
			page: 0,
			draft: false,
			note: null,
			other: undefined,
		});
		const xhr = await sentXhr();
		expect([xhr.method, xhr.url]).toEqual(["POST", "/api/documents"]);
		expect(xhr.headers).toMatchObject({
			authorization: "Bearer t1",
			"x-app": "1",
		});
		expect(xhr.headers["content-type"]).toBeUndefined();
		const form = xhr.body;
		if (!(form instanceof FormData)) throw new Error("not a form");
		expect([...form.keys()]).toEqual([
			"file",
			"photos[]",
			"photos[]",
			"kind",
			"page",
			"draft",
		]);
		expect([form.get("page"), form.get("draft")]).toEqual(["0", "false"]);

		xhr.upload.onprogress?.({ lengthComputable: true, loaded: 1, total: 4 });
		expect(sending.progress()).toBe(0.25);
		xhr.answer(200, { id: 7 });
		await expect(sending).resolves.toEqual({ id: 7 });
		expect(sending.progress()).toBe(1);
	});

	it("takes a FormData, another method, an answer without a body", async () => {
		const form = new FormData();
		const sending = new HttpClient({ credentials: "include" }).upload(
			"/me",
			form,
			{ method: "PUT" },
		);
		const xhr = await sentXhr();
		expect(xhr.body).toBe(form);
		expect(xhr.method).toBe("PUT");
		expect(xhr.withCredentials).toBe(true);
		xhr.answer(204);
		await expect(sending).resolves.toBeNull();
	});

	it("rejects a refusal as every other request does", async () => {
		const sending = new HttpClient().upload("/d", { file });
		const outcome = sending.catch((error: unknown) => error);
		(await sentXhr()).answer(422, { errors: [{ field: "file" }] });
		const error = await outcome;
		if (!isHttpError(error)) throw new Error("not an http error");
		expect(error.status).toBe(422);
		expect(error.data).toEqual({ errors: [{ field: "file" }] });
		expect(error.message).toContain("/d");
	});

	it("rejects without an answer, and a field a form cannot carry", async () => {
		const sending = new HttpClient().upload("/d", { file });
		const outcome = sending.catch((error: unknown) => error);
		(await sentXhr()).onerror?.();
		expect(await outcome).toBeInstanceOf(TypeError);

		const wrong: Record<string, never> = JSON.parse('{"meta":{"a":1}}');
		await expect(new HttpClient().upload("/d", wrong)).rejects.toThrow(
			/"meta"/,
		);
	});

	it("stops on abort(), on the caller's signal and on the timeout", async () => {
		const client = new HttpClient();
		const caught = (promise: Promise<unknown>) =>
			promise.catch((error: unknown) => error);

		const first = client.upload("/d", { file });
		first.abort();
		expect(isAbortError(await caught(first))).toBe(true);

		const controller = new AbortController();
		const removed = vi.spyOn(controller.signal, "removeEventListener");
		FakeXhr.sent = [];
		const second = client.upload("/d", { file }, { signal: controller.signal });
		const outcome = caught(second);
		await sentXhr();
		controller.abort();
		expect(isAbortError(await outcome)).toBe(true);
		expect(removed).toHaveBeenCalled();

		vi.useFakeTimers();
		const third = caught(client.upload("/d", { file }, { timeout: 50 }));
		await vi.advanceTimersByTimeAsync(60);
		expect(await third).toMatchObject({ name: "TimeoutError" });
	});

	it("without XMLHttpRequest, or to leave cookies out, uses fetch", async () => {
		const fetched = vi.fn(async () => Response.json({ ok: 1 }));
		vi.stubGlobal("fetch", fetched);
		const omit = new HttpClient({ credentials: "omit" }).upload("/d", { file });
		await expect(omit).resolves.toEqual({ ok: 1 });
		vi.stubGlobal("XMLHttpRequest", undefined);
		const bare = new HttpClient().upload("/d", { file });
		expect(bare.progress()).toBe(0);
		await bare;
		expect(bare.progress()).toBe(1);
		expect(fetched).toHaveBeenCalledTimes(2);
		expect(FakeXhr.sent).toEqual([]);
	});

	it("the timeout and the signal cover the answer's body too", async () => {
		vi.stubGlobal("XMLHttpRequest", undefined);
		// Its headers come at once, its body never ends, as `fetch` has it.
		vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
			const body = new ReadableStream({
				start(stream) {
					init.signal?.addEventListener("abort", () =>
						stream.error(init.signal?.reason),
					);
				},
			});
			return new Response(body);
		});
		const client = new HttpClient();
		await expect(
			client.upload("/d", { file }, { timeout: 20 }),
		).rejects.toMatchObject({ name: "TimeoutError" });

		const controller = new AbortController();
		const sending = client.upload("/d", {}, { signal: controller.signal });
		await vi.waitFor(() => expect(sending.progress()).toBe(1));
		controller.abort();
		expect(isAbortError(await sending.catch((e: unknown) => e))).toBe(true);
	});

	it("rejects when the token cannot be read, as every other request", async () => {
		const client = new HttpClient({
			token: () => {
				throw new Error("no storage");
			},
		});
		const sending = client.upload("/d", { file });
		expect(sending.progress()).toBe(0);
		await expect(sending).rejects.toThrow("no storage");
		expect(FakeXhr.sent).toEqual([]);
	});

	it("is a task of command()", async () => {
		const client = new HttpClient();
		const send = command((f: File) =>
			client.upload<{ id: number }>("/d", { f }),
		);
		const run = send.run(file);
		(await sentXhr()).answer(200, { id: 1 });
		await run;
		expect(send.data()).toEqual({ id: 1 });
	});
});

describe("aurora > http > onUploadProgress", () => {
	const file = new File(["x"], "a.txt");
	const fetched = vi.fn(async (_url: string, _init: RequestInit) =>
		Response.json({ by: "fetch" }),
	);
	const report = (xhr: FakeXhr, loaded: number) =>
		xhr.upload.onprogress?.({ lengthComputable: true, loaded, total: 4 });

	beforeEach(() => {
		FakeXhr.sent = [];
		fetched.mockClear();
		vi.stubGlobal("XMLHttpRequest", FakeXhr);
		vi.stubGlobal("fetch", fetched);
	});
	afterEach(() => vi.unstubAllGlobals());

	it("says how much went, and 1 once and last", async () => {
		const client = new HttpClient({ baseURL: "/api", token: "t1" });
		for (const last of [3, 4]) {
			FakeXhr.sent = [];
			const seen: number[] = [];
			const sending = client.put<{ id: number }>("/photo", file, {
				onUploadProgress: (fraction) => seen.push(fraction),
			});
			const xhr = await sentXhr();
			expect([xhr.method, xhr.url]).toEqual(["PUT", "/api/photo"]);
			expect(xhr.body).toBe(file);
			expect(xhr.headers.authorization).toBe("Bearer t1");
			report(xhr, 1);
			report(xhr, last);
			xhr.answer(200, { id: 7 });
			await expect(sending).resolves.toEqual({ id: 7 });
			expect(seen).toEqual(last === 4 ? [0.25, 1] : [0.25, 0.75, 1]);
		}
		expect(fetched).not.toHaveBeenCalled();
	});

	it("rejects a refusal, a lost connection and an abort as fetch does", async () => {
		const client = new HttpClient();
		const onUploadProgress = () => {};
		const caught = (promise: Promise<unknown>) =>
			promise.catch((error: unknown) => error);

		const refused = caught(client.post("/d", file, { onUploadProgress }));
		(await sentXhr()).answer(422, { errors: [{ field: "file" }] });
		const error = await refused;
		if (!isHttpError(error)) throw new Error("not an http error");
		expect(error.data).toEqual({ errors: [{ field: "file" }] });

		FakeXhr.sent = [];
		const lost = caught(client.post("/d", file, { onUploadProgress }));
		(await sentXhr()).onerror?.();
		expect(await lost).toBeInstanceOf(TypeError);

		const signal = AbortSignal.abort();
		FakeXhr.sent = [];
		const early = caught(client.post("/d", file, { onUploadProgress, signal }));
		expect(isAbortError(await early)).toBe(true);
		expect(FakeXhr.sent).toEqual([]);

		const late = caught(
			client.post("/d", file, { onUploadProgress, timeout: 10 }),
		);
		expect(await late).toMatchObject({ name: "TimeoutError" });
	});

	it("keeps fetch without it, and where nothing can be measured", async () => {
		const seen = vi.fn();
		const client = new HttpClient();
		const measured = { onUploadProgress: seen };
		await client.post("/d", file);
		await client.get("/d", measured);
		await client.post("/d", undefined, measured);
		await client.post("/d", new ReadableStream(), measured);
		await client.post("/d", file, { ...measured, credentials: "omit" });
		vi.stubGlobal("XMLHttpRequest", undefined);
		await client.post("/d", file, measured);
		expect(fetched).toHaveBeenCalledTimes(6);
		expect(FakeXhr.sent).toEqual([]);
		expect(seen).not.toHaveBeenCalled();
	});

	it("is told by upload() too, beside its signal", async () => {
		const seen: number[] = [];
		const sending = new HttpClient().upload(
			"/d",
			{ file },
			{ onUploadProgress: (fraction) => seen.push(fraction) },
		);
		const xhr = await sentXhr();
		report(xhr, 2);
		expect(sending.progress()).toBe(0.5);
		xhr.answer(204);
		await sending;
		expect(seen).toEqual([0.5, 1]);
	});

	it("an error it throws does not lose the request", async () => {
		const sending = new HttpClient().post("/d", file, {
			onUploadProgress: () => {
				throw new Error("no");
			},
		});
		const xhr = await sentXhr();
		// The browser reports what an event handler throws, and goes on.
		expect(() => xhr.answer(200, { id: 7 })).toThrow("no");
		await expect(sending).resolves.toEqual({ id: 7 });
	});
});

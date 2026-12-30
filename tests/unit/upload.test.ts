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
	responseText = "";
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
		this.responseText = data === undefined ? "" : JSON.stringify(data);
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

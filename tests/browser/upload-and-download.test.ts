import { afterEach, describe, expect, it, vi } from "vitest";
import { effect, HttpClient, isAbortError } from "../../src/index.js";

interface Received {
	bytes: number;
	head: string;
	headers: Record<string, string>;
}

const file = (size: number) =>
	new File([new Uint8Array(size)], "scan été.pdf", { type: "application/pdf" });

/** Against the server of `support/fileServer.ts`. */
describe("aurora > browser > upload and download", () => {
	afterEach(() => vi.restoreAllMocks());

	it("sends the bytes and says how far it is", async () => {
		const client = new HttpClient({ token: "t0" });
		const sending = client.upload<Received>("/__files/upload", {
			kind: "invoice",
			file: file(12_000_000),
		});
		const seen: number[] = [];
		const stop = effect(() => {
			seen.push(sending.progress());
		});
		const received = await sending;
		stop();

		expect(received.bytes).toBeGreaterThan(12_000_000);
		expect(received.head).toContain('name="kind"');
		expect(received.head).toContain('filename="scan été.pdf"');
		expect(received.headers.authorization).toBe("Bearer t0");
		expect(received.headers["content-type"]).toMatch(
			/^multipart\/form-data; boundary=/,
		);
		expect(seen[0]).toBe(0);
		expect(seen.at(-1)).toBe(1);
		expect(seen.some((at) => at > 0 && at < 1)).toBe(true);
		expect(seen).toEqual([...seen].sort((a, b) => a - b));
	});

	it("abort() stops the request itself, not only its promise", async () => {
		const client = new HttpClient();
		const before = await client.get<number>("/__files/interrupted");
		const sending = client.upload("/__files/upload", {
			file: file(40_000_000),
		});
		const outcome = sending.catch((error: unknown) => error);
		await vi.waitFor(() => expect(sending.progress()).toBeGreaterThan(0));
		sending.abort();
		expect(isAbortError(await outcome)).toBe(true);
		await vi.waitFor(async () =>
			expect(await client.get<number>("/__files/interrupted")).toBe(before + 1),
		);
	});

	it("sends the same headers as a request made with fetch", async () => {
		document.cookie = "XSRF-TOKEN=abc; path=/";
		const client = new HttpClient({ token: "t0", headers: { "x-app": "1" } });
		const ours = ({ headers }: Received) => [
			headers.authorization,
			headers["x-xsrf-token"],
			headers["x-app"],
			headers.accept,
			headers.cookie,
		];
		const url = "/__files/upload";
		const byXhr = await client.upload<Received>(url, { a: 1 });
		const byFetch = await client.post<Received>(url, { a: 1 });
		expect(ours(byXhr)).toEqual(ours(byFetch));
		expect(ours(byXhr)).toContain("abc");
	});

	it("downloads the exact bytes, under the server's name", async () => {
		const client = new HttpClient();
		const received = await client.blob("/__files/report");
		expect(received.name).toBe("relevé 2026.pdf");
		expect(received.type).toBe("application/pdf");
		expect([...new Uint8Array(await received.blob.arrayBuffer())]).toEqual([
			0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0xfe,
		]);

		const saved: string[] = [];
		vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
			this: HTMLAnchorElement,
		) {
			saved.push(this.download, this.protocol);
		});
		await client.download("/__files/report", { filename: "other.pdf" });
		expect(saved).toEqual(["relevé 2026.pdf", "blob:"]);
	});
});

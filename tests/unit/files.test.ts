import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fileNameFrom } from "../../src/files.js";
import { HttpClient, isHttpError, saveFile } from "../../src/index.js";

describe("aurora > files > the name in Content-Disposition", () => {
	it.each([
		[
			"attachment; filename=\"a.pdf\"; filename*=UTF-8''relev%C3%A9.pdf",
			"relevé.pdf",
		],
		["attachment; filename*=ISO-8859-1''relev%E9.pdf", "relevé.pdf"],
		['attachment; filename="a \\"b\\"; c.pdf"', 'a "b"; c.pdf'],
		["attachment; filename=plain.pdf", "plain.pdf"],
		// Malformed: the plain name is what is left.
		["attachment; filename=\"a.pdf\"; filename*=UTF-8''%E0%A4%A", "a.pdf"],
		['attachment; filename="../../etc/passwd"', "passwd"],
		['attachment; filename="C:\\\\tmp\\\\x.pdf"', "x.pdf"],
		["attachment", null],
		['attachment; filename=""', null],
		[null, null],
	])("%s gives %s", (header, name) => {
		expect(fileNameFrom(header)).toBe(name);
	});
});

describe("aurora > files > saving", () => {
	const saved: Array<{ name: string; href: string }> = [];
	const create = vi.fn((_blob: Blob) => "blob:x");
	const revoke = vi.fn();

	beforeEach(() => {
		saved.length = 0;
		vi.useFakeTimers();
		vi.stubGlobal(
			"URL",
			Object.assign(URL, { createObjectURL: create, revokeObjectURL: revoke }),
		);
		vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
			this: HTMLAnchorElement,
		) {
			saved.push({ name: this.download, href: this.href });
		});
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllGlobals();
		vi.restoreAllMocks();
		create.mockClear();
		revoke.mockClear();
	});

	const answer = (response: Response) =>
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => response),
		);

	it("saveFile saves a text, and lets go of it later", () => {
		saveFile("clients.csv", "a;b", "text/csv");
		expect(saved).toEqual([{ name: "clients.csv", href: "blob:x" }]);
		expect(create.mock.calls[0]?.[0].type).toBe("text/csv;charset=utf-8");
		expect(document.querySelector("a")).toBeNull();
		expect(revoke).not.toHaveBeenCalled();
		vi.runAllTimers();
		expect(revoke).toHaveBeenCalledWith("blob:x");
	});

	it("the page does not see a click", () => {
		vi.mocked(HTMLAnchorElement.prototype.click).mockRestore();
		const seen = vi.fn((event: Event) => event.preventDefault());
		for (const capture of [true, false]) {
			window.addEventListener("click", seen, capture);
		}
		try {
			saveFile("a.txt", "a");
			expect(seen).not.toHaveBeenCalled();
		} finally {
			for (const capture of [true, false]) {
				window.removeEventListener("click", seen, capture);
			}
		}
	});

	it("download falls back to `filename`, then to the URL", async () => {
		answer(new Response("x"));
		await new HttpClient().download("/d/1", { filename: "mine.pdf" });
		answer(new Response("x"));
		await new HttpClient().download("/files/report%20a.pdf?v=2");
		expect(saved.map((file) => file.name)).toEqual([
			"mine.pdf",
			"report a.pdf",
		]);
	});

	it("a refusal rejects with the server's data, and saves nothing", async () => {
		answer(Response.json({ message: "Gone" }, { status: 410 }));
		const error = await new HttpClient().download("/d/1").catch((e) => e);
		expect(isHttpError(error) && error.data).toEqual({ message: "Gone" });
		expect(saved).toEqual([]);
	});

	it("on a server, says so before any request", async () => {
		const fetched = vi.fn();
		vi.stubGlobal("fetch", fetched);
		vi.stubGlobal("document", undefined);
		await expect(new HttpClient().download("/d/1")).rejects.toMatchObject({
			code: "E_AURORA_NO_BROWSER",
		});
		expect(() => saveFile("a", "b")).toThrow(/cannot run on the server/);
		expect(fetched).not.toHaveBeenCalled();
	});
});

import { RpcError, RpcRemoteError } from "@c9up/comet";
import { describe, expect, it } from "vitest";
import { E_AURORA_HTTP_REQUEST_FAILED } from "../../src/errors.js";
import { errorMessage, fieldErrors } from "../../src/index.js";

const http = (status: number, data?: unknown) =>
	new E_AURORA_HTTP_REQUEST_FAILED(new Response(null, { status }), data);
const issues = [
	{ field: "email", rule: "email", message: "Not an address" },
	{ field: "email", rule: "max", message: "Too long" },
	{ field: "name", rule: "required", message: "Required" },
];
const hostile = new Proxy(new Error("x"), {
	get() {
		throw new Error("no");
	},
});

describe("aurora > failure > errorMessage", () => {
	it.each([
		["a REST validation", http(422, { errors: issues }), "Not an address"],
		[
			"ream's refusal",
			http(403, { error: { code: "E", message: "No" } }),
			"No",
		],
		["a message", http(409, { message: "Taken" }), "Taken"],
		["a text error", http(400, { error: "Bad" }), "Bad"],
		["a list of texts", http(422, { errors: ["Too large"] }), "Too large"],
		["JSON:API", http(404, { errors: [{ title: "Not here" }] }), "Not here"],
		["an RPC refusal", new RpcRemoteError(-32009, "Taken"), "Taken"],
		[
			"an RPC validation",
			new RpcError(-32602, "Invalid params", issues),
			"Not an address",
		],
	])("%s", (_name, error, message) => {
		expect(errorMessage(error, "Failed")).toBe(message);
	});

	it.each([
		["offline", new TypeError("Failed to fetch")],
		["a page of HTML", http(502, "<html>")],
		["a crash", http(500, { message: "SELECT * FROM users" })],
		["a crash with a list", http(500, { errors: ["at db.ts:12"] })],
		["an RPC crash", new RpcError(-32603, "column x does not exist")],
		["an RPC crash with data", new RpcError(-32603, "x", { stack: "…" })],
		["bare invalid params", new RpcError(-32602, "Invalid params")],
		["nothing", undefined],
		["null", null],
		["a text", "boom"],
		["a number", 3],
		["an object", {}],
		["an error that throws when read", hostile],
	])("falls back for %s", (_name, error) => {
		expect(errorMessage(error, "Failed")).toBe("Failed");
		expect(errorMessage(error, " ")).toBe("Error");
		expect(errorMessage(error)).toBe("Error");
		expect(fieldErrors(error)).toEqual({});
	});
});

it("aurora > failure > errorMessage takes a fallback that is not a text", () => {
	// What a page in JavaScript can pass.
	for (const fallback of [null, 3, {}]) {
		expect(Reflect.apply(errorMessage, undefined, [{}, fallback])).toBe(
			"Error",
		);
	}
});

describe("aurora > failure > fieldErrors", () => {
	const expected = { email: "Not an address", name: "Required" };
	it.each([
		["REST", http(422, { errors: issues })],
		["RPC", new RpcError(-32602, "Invalid params", issues)],
		[
			"an object",
			http(422, {
				errors: { email: ["Not an address", "x"], name: "Required" },
			}),
		],
		[
			"JSON:API",
			http(422, {
				errors: [
					{
						detail: "Not an address",
						source: { pointer: "/data/attributes/email" },
					},
					{ title: "Required", source: { pointer: "name" } },
				],
			}),
		],
	])("from %s, the first message of each", (_name, error) => {
		expect(fieldErrors(error)).toEqual(expected);
	});
});

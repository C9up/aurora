// @vitest-environment node
import { execFileSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Kernel } from "@c9up/ream/console";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as commands from "../../src/commands.js";

const packageRoot = path.resolve(
	path.dirname(fileURLToPath(import.meta.url)),
	"../..",
);
let app: string;
let said: string;

beforeEach(() => {
	// Inside the package, so what is generated finds `@c9up/aurora` as an
	// application would.
	app = mkdtempSync(path.join(packageRoot, ".page-service-"));
	said = "";
	vi.spyOn(process, "cwd").mockReturnValue(app);
	for (const method of ["log", "warn", "error"] as const) {
		vi.spyOn(console, method).mockImplementation((line) => {
			said += `${line}\n`;
		});
	}
});

afterEach(() => {
	vi.restoreAllMocks();
	process.exitCode = undefined;
	rmSync(app, { recursive: true, force: true });
});

/** Through ream's own console, as `ream make:page-service …` runs it. */
async function ream(...argv: string[]): Promise<number> {
	const kernel = Kernel.create();
	kernel.addLoader(commands);
	await kernel.handle(argv);
	return kernel.exitCode ?? 0;
}

const read = (file: string) => readFileSync(path.join(app, file), "utf8");
const put = (file: string, content: string) => {
	mkdirSync(path.dirname(path.join(app, file)), { recursive: true });
	writeFileSync(path.join(app, file), content);
};
const SERVICES = "resources/pages/services";

describe("aurora > make:page-service", () => {
	it("writes a service that calls the RPC method of its name", async () => {
		expect(await ream("make:page-service", "work-category")).toBe(0);
		expect(readdirSync(path.join(app, SERVICES)).sort()).toEqual([
			"api.js",
			"workCategory.js",
		]);

		// What was written runs, and calls the server where it says it does.
		const fetched = vi.fn(async (_url: unknown, init?: RequestInit) => {
			const { id } = JSON.parse(String(init?.body));
			return Response.json({ jsonrpc: "2.0", id, result: ["one"] });
		});
		vi.stubGlobal("fetch", fetched);
		try {
			const module = await import(
				pathToFileURL(path.join(app, SERVICES, "workCategory.js")).href
			);
			expect(await module.workCategoryService.list()).toEqual(["one"]);
		} finally {
			vi.unstubAllGlobals();
		}
		expect(JSON.parse(String(fetched.mock.calls[0]?.[1]?.body)).method).toBe(
			"work-category.list",
		);
	});

	it("leaves an existing service alone, unless --force", async () => {
		put(`${SERVICES}/client.js`, "// mine\n");
		expect(await ream("make:page-service", "client")).toBe(1);
		expect(said).toContain("client.js already exists");
		expect(read(`${SERVICES}/client.js`)).toBe("// mine\n");

		expect(await ream("make:page-service", "client", "--force")).toBe(0);
		expect(said).toContain("Overwrote");
		expect(read(`${SERVICES}/client.js`)).toContain("class ClientService");
	});

	it("never touches the app's client, even with --force", async () => {
		put(`${SERVICES}/api.js`, "export const api = mine\n");
		expect(await ream("make:page-service", "client", "--force")).toBe(0);
		expect(read(`${SERVICES}/api.js`)).toBe("export const api = mine\n");
		expect(said).not.toContain("does not export");
	});

	it("says so when services/api.js is something else", async () => {
		put(`${SERVICES}/api.js`, "export const apiUrl = '/v1'\n");
		expect(await ream("make:page-service", "client")).toBe(0);
		expect(said).toContain("does not export `api`");
	});

	it("follows pages.root of config/aurora.ts, and --dir over it", async () => {
		put(
			"config/aurora.ts",
			"export default { pages: { root: 'client/pages' } }\n",
		);
		await ream("make:page-service", "client");
		expect(read("client/pages/services/client.js")).toContain("ClientService");

		await ream("make:page-service", "client", "--dir=elsewhere");
		expect(read("elsewhere/client.js")).toContain("ClientService");
	});

	it("asks for --dir when the config cannot be read, and writes nothing", async () => {
		put("config/aurora.ts", "throw new Error('DB_HOST is missing')\n");
		expect(await ream("make:page-service", "client")).toBe(1);
		expect(said).toContain("DB_HOST is missing");
		expect(said).toContain("--dir");
		expect(readdirSync(app)).toEqual(["config"]);
	});

	it.each(["../secrets", "a/b", "9lives", "client's", "api"])(
		"refuses the name %j and writes nothing",
		async (name) => {
			expect(await ream("make:page-service", name)).toBe(1);
			expect(readdirSync(app)).toEqual([]);
		},
	);

	it("writes TypeScript that type-checks with --ts", async () => {
		expect(await ream("make:page-service", "client", "--ts")).toBe(0);
		vi.mocked(process.cwd).mockRestore();
		const check = () =>
			execFileSync(
				process.execPath,
				[
					path.join(packageRoot, "node_modules/typescript/bin/tsc"),
					..."--noEmit --ignoreConfig --strict --noImplicitOverride --skipLibCheck".split(
						" ",
					),
					..."--module nodenext --moduleResolution nodenext --target es2022".split(
						" ",
					),
					..."--types node --lib es2023,dom,dom.iterable".split(" "),
					path.join(app, SERVICES, "client.ts"),
				],
				{ cwd: packageRoot, encoding: "utf8", stdio: "pipe" },
			);
		expect(check()).toBe("");
	}, 30_000);

	it("does not take the name of ream's own command", async () => {
		const [metadata] = await commands.getMetaData();
		expect(metadata?.commandName).toBe("make:page-service");
		expect(await commands.getCommand({ commandName: "make:service" })).toBe(
			null,
		);
	});
});

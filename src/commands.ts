/**
 * `@c9up/aurora/commands`: the console commands aurora ships.
 *
 *   // reamrc.ts, written by `ream configure @c9up/aurora`
 *   commands: [() => import('@c9up/aurora/commands')]
 *
 * One command, `make:page-service client`: the file of a page service, and the
 * app's client next to it when there is none. Not `make:service`, which is
 * ream's and writes a service of the server.
 *
 * The console's contract is described here, as `configure.ts` describes the
 * codemods: aurora does not depend on ream.
 */

import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

interface ArgumentMetaData {
	type: "string";
	propertyName: string;
	argumentName: string;
	description: string;
	required: boolean;
}

interface FlagMetaData {
	type: "string" | "boolean";
	propertyName: string;
	flagName: string;
	description: string;
	alias: string[];
	required: boolean;
}

function booleanFlag(
	name: string,
	description: string,
	alias: string[] = [],
): FlagMetaData {
	return {
		type: "boolean",
		propertyName: name,
		flagName: name,
		description,
		alias,
		required: false,
	};
}

/** `work-category`, `work_category`, `WorkCategory` → `["work", "category"]`. */
function words(name: string): string[] {
	return name
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.replace(/([A-Z])([A-Z][a-z])/g, "$1 $2")
		.split(/[-_ ]+/)
		.filter((word) => word !== "")
		.map((word) => word.toLowerCase());
}

const capitalize = (word: string) =>
	word.charAt(0).toUpperCase() + word.slice(1);

function apiSource(): string {
	return `import { createApi } from '@c9up/aurora/api'
import { redirect } from '@c9up/aurora'

/** The app's one client: every service is built on it. */
export const api = createApi({
  // With a token instead of a cookie session: token: () => storage.get('token')
  onUnauthorized: () => redirect('/login'),
})
`;
}

function serviceSource(prefix: string, base: string, typed: boolean): string {
	const className = `${capitalize(base)}Service`;
	const list = typed ? "this.call<unknown[]>('list')" : "this.call('list')";
	return `import { Service } from '@c9up/aurora/api'
import { api } from './api.js'

class ${className} extends Service {
  ${typed ? "override " : ""}prefix = '${prefix}'

  /** The RPC method \`${prefix}.list\`. */
  list() {
    return ${list}
  }
}

export const ${base}Service = new ${className}(api)
`;
}

/** Does this module export a value named \`api\`? Read, not run. */
function exportsApi(source: string): boolean {
	return (
		/^\s*export\s+(?:const|let|var|function|class)\s+api\b/m.test(source) ||
		/^\s*export\s*\{[^}]*\bapi\s*[,}]/m.test(source)
	);
}

/**
 * Where the app's pages live: `pages.root` of `config/aurora.ts`, read from the
 * file because the command runs without booting the app.
 */
async function pagesRoot(cwd: string): Promise<string> {
	const file = join(cwd, "config", "aurora.ts");
	if (existsSync(file)) {
		const config: unknown = Reflect.get(
			await import(/* @vite-ignore */ pathToFileURL(file).href),
			"default",
		);
		const pages = property(config, "pages");
		const root = property(pages, "root");
		if (typeof root === "string") return root;
	}
	return "resources/pages";
}

function property(value: unknown, key: string): unknown {
	return typeof value === "object" && value !== null
		? Reflect.get(value, key)
		: undefined;
}

class MakePageService {
	static commandName = "make:page-service";
	static description = "Generate a service the pages call the server with";
	static help = [
		"Writes <pages>/services/<name>.js, and services/api.js when there is none.",
		"The name is the prefix of the RPC methods: `client` calls `client.list`.",
	];
	// Files only: nothing to boot, and no database to reach.
	static options = { startApp: false };
	static args: ArgumentMetaData[] = [
		{
			type: "string",
			propertyName: "name",
			argumentName: "name",
			description: "Prefix of the RPC methods it calls, such as `client`",
			required: true,
		},
	];
	static flags: FlagMetaData[] = [
		booleanFlag("ts", "Write TypeScript, for an app that compiles its pages"),
		booleanFlag("force", "Overwrite the service file if it exists", ["f"]),
		{
			type: "string",
			propertyName: "dir",
			flagName: "dir",
			description: "Folder of the services, instead of <pages>/services",
			alias: [],
			required: false,
		},
	];

	declare name: string;
	declare ts?: boolean;
	declare force?: boolean;
	declare dir?: string;
	/** Read by the console once `run` is over. */
	declare exitCode?: number;

	async run(): Promise<void> {
		// Refused rather than cleaned: the name becomes a path and an identifier.
		if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(this.name)) {
			this.#fail(
				`invalid name ${JSON.stringify(this.name)}: a letter, then letters, digits, "-" or "_"`,
			);
			return;
		}
		const base = words(this.name)
			.map((word, index) => (index === 0 ? word : capitalize(word)))
			.join("");
		if (base === "api") {
			this.#fail(
				'"api" is the file of the client: give the service another name',
			);
			return;
		}

		const cwd = process.cwd();
		let dir: string;
		try {
			dir = resolve(cwd, this.dir ?? join(await pagesRoot(cwd), "services"));
		} catch (error) {
			const why = error instanceof Error ? error.message : String(error);
			this.#fail(
				`config/aurora.ts could not be read (${why}): say where the services go with --dir`,
			);
			return;
		}

		const extension = this.ts === true ? "ts" : "js";
		const service = join(dir, `${base}.${extension}`);
		const shown = (file: string) => relative(cwd, file) || file;

		await mkdir(dir, { recursive: true });
		const force = this.force === true;
		const replaced = force && existsSync(service);
		const written = await write(
			service,
			serviceSource(this.name, base, this.ts === true),
			force,
		);
		if (!written) {
			this.#fail(`${shown(service)} already exists: --force overwrites it`);
			return;
		}
		console.log(`${replaced ? "Overwrote" : "Created"} ${shown(service)}`);

		// The client is the app's own, shared by every service: written when there
		// is none, and never overwritten, `--force` or not.
		const client = ["js", "ts"]
			.map((ext) => join(dir, `api.${ext}`))
			.find((file) => existsSync(file));
		if (client === undefined) {
			const file = join(dir, `api.${extension}`);
			await write(file, apiSource(), false);
			console.log(`Created ${shown(file)}`);
		} else if (!exportsApi(await readFile(client, "utf8"))) {
			console.warn(
				`[aurora] ${shown(client)} does not export \`api\`, which the service imports`,
			);
		}
	}

	#fail(message: string): void {
		console.error(`[aurora] ${message}`);
		this.exitCode = 1;
	}
}

/** Write the file; `false` when it is there and may not be overwritten. */
async function write(
	file: string,
	content: string,
	force: boolean,
): Promise<boolean> {
	try {
		// `wx`: the check and the write are one step, so nothing is lost between.
		await writeFile(file, content, { flag: force ? "w" : "wx" });
		return true;
	} catch (error) {
		if (property(error, "code") === "EEXIST") return false;
		throw error;
	}
}

/** What the console lists a command with. */
const META_DATA = {
	commandName: MakePageService.commandName,
	namespace: "make",
	description: MakePageService.description,
	help: MakePageService.help,
	aliases: [],
	options: MakePageService.options,
	args: MakePageService.args,
	flags: MakePageService.flags,
};

export async function getMetaData(): Promise<(typeof META_DATA)[]> {
	return [META_DATA];
}

export async function getCommand(metadata: {
	commandName: string;
}): Promise<typeof MakePageService | null> {
	return metadata.commandName === MakePageService.commandName
		? MakePageService
		: null;
}

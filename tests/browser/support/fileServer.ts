import type { IncomingMessage, ServerResponse } from "node:http";
import { setTimeout as wait } from "node:timers/promises";

/**
 * A real server for the upload and download tests, on the page's own origin:
 * bytes sent by the browser's network stack, read slowly enough to see them go.
 */
interface ServerWithMiddlewares {
	middlewares: {
		use(
			path: string,
			handler: (request: IncomingMessage, response: ServerResponse) => void,
		): void;
	};
}

export function fileServer() {
	let interrupted = 0;
	return {
		name: "aurora-test-file-server",
		configureServer(server: ServerWithMiddlewares) {
			server.middlewares.use("/__files/upload", async (request, response) => {
				let bytes = 0;
				const heads: string[] = [];
				try {
					for await (const chunk of request) {
						if (bytes === 0) heads.push(String(chunk).slice(0, 2000));
						bytes += chunk.length;
						await wait(2);
					}
				} catch {
					interrupted++;
					return;
				}
				response.setHeader("content-type", "application/json");
				response.end(
					JSON.stringify({ bytes, head: heads[0], headers: request.headers }),
				);
			});
			server.middlewares.use("/__files/interrupted", (_request, response) => {
				response.setHeader("content-type", "application/json");
				response.end(JSON.stringify(interrupted));
			});
			server.middlewares.use("/__files/report", (_request, response) => {
				response.setHeader("content-type", "application/pdf");
				response.setHeader(
					"content-disposition",
					"attachment; filename=\"releve.pdf\"; filename*=UTF-8''relev%C3%A9%202026.pdf",
				);
				response.end(Buffer.from([0x25, 0x50, 0x44, 0x46, 0x00, 0xff, 0xfe]));
			});
		},
	};
}

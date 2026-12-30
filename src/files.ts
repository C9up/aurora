/// <reference lib="dom" preserve="true" />
/**
 * Files between a page and the device it runs on.
 */

import { E_AURORA_NO_BROWSER } from "./errors.js";

/**
 * How long the address of a saved file stays valid. The click only asks for the
 * file: Safari reads it later, and a browser that asks where to save it waits
 * for the answer. Revoked too soon, the file is empty or never comes.
 */
const KEEP_MS = 60_000;

/**
 * Save something the page already has, as if it had been downloaded:
 *
 *     saveFile("clients.csv", rows.join("\n"), "text/csv")
 *
 * `type` is for a text; a `Blob` has its own.
 */
export function saveFile(
	name: string,
	content: string | Blob,
	type = "text/plain",
): void {
	if (typeof document === "undefined") {
		throw new E_AURORA_NO_BROWSER(["saveFile()"]);
	}
	const blob =
		typeof content === "string"
			? new Blob([content], {
					type: type.includes("charset") ? type : `${type};charset=utf-8`,
				})
			: content;
	const url = URL.createObjectURL(blob);
	const link = document.createElement("a");
	link.href = url;
	// Present even when empty: without it the page would go to the file.
	link.download = name;
	// Never put in the page: its click would close the menu or the dialog that
	// closes on a click outside of it.
	link.click();
	setTimeout(() => URL.revokeObjectURL(url), KEEP_MS);
}

/** `filename*=UTF-8''…` (RFC 8187): the only form that carries any character. */
const EXTENDED = /(?:^|;)\s*filename\*\s*=\s*([\w-]+)'[^']*'([^;\s]+)/i;
/** `filename="…"`, or without quotes. */
const PLAIN = /(?:^|;)\s*filename\s*=\s*(?:"((?:\\.|[^"\\])*)"|([^;"]+))/i;

/** The file name in a `Content-Disposition`, or `null`. Never throws. */
export function fileNameFrom(disposition: string | null): string | null {
	if (disposition === null) return null;
	const [, charset, encoded] = EXTENDED.exec(disposition) ?? [];
	const extended =
		charset !== undefined && encoded !== undefined
			? decode(charset, encoded)
			: null;
	const [, quoted, bare] = PLAIN.exec(disposition) ?? [];
	return (
		baseName(extended) ??
		baseName(quoted?.replace(/\\(.)/g, "$1") ?? bare ?? null)
	);
}

/** The last part of a URL's path, for a file nobody named. */
export function fileNameFromUrl(url: string): string {
	const path = url.replace(/[?#].*$/s, "").replace(/\/+$/, "");
	const last = path.slice(path.lastIndexOf("/") + 1);
	return baseName(decode("utf-8", last)) ?? "download";
}

function decode(charset: string, encoded: string): string | null {
	try {
		if (charset.toLowerCase() === "utf-8") return decodeURIComponent(encoded);
		// The other one RFC 5987 required: one byte, one character.
		return encoded.replace(/%([\da-f]{2})/gi, (_, hex: string) =>
			String.fromCharCode(Number.parseInt(hex, 16)),
		);
	} catch {
		return null;
	}
}

/** A name only: a server does not choose the folder. */
function baseName(name: string | null): string | null {
	const last = name?.split(/[/\\]/).pop()?.trim();
	return last === undefined || last === "" ? null : last;
}

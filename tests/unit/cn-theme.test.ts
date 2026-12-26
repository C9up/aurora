import { describe, expect, it } from "vitest";
import { cn, extendTheme } from "../../src/index.js";

describe("cn > the (--var) shorthand", () => {
	it.each([
		["rounded-md", "rounded-(--radius-field)", "rounded-(--radius-field)"],
		["w-(--x)", "w-10", "w-10"],
		["w-(--image-width)", "size-10", "size-10"],
		["p-2", "p-(--gap)", "p-(--gap)"],
		["flex-1", "flex-(--grow)", "flex-(--grow)"],
		["shadow-sm", "shadow-(--card)", "shadow-(--card)"],
		["hover:w-(--x)", "hover:w-4", "hover:w-4"],
		// A bare variable is a color where Tailwind reads one, a label decides.
		["text-sm", "text-(--ink)", "text-sm text-(--ink)"],
		["text-sm", "text-(length:--size)", "text-(length:--size)"],
		["border-2", "border-(--line)", "border-2 border-(--line)"],
		["border-2", "border-(length:--w)", "border-(length:--w)"],
		["shadow-sm", "shadow-(color:--ink)", "shadow-sm shadow-(color:--ink)"],
	])("%s + %s", (first, second, merged) => {
		expect(cn(first, second)).toBe(merged);
	});
});

describe("cn > the names of an app's theme", () => {
	it("merges a radius name without any registration", () => {
		expect(cn("rounded-md p-2", "rounded-field")).toBe("p-2 rounded-field");
		expect(cn("rounded-md", "rounded-tl-field")).toBe(
			"rounded-md rounded-tl-field",
		);
	});

	it("reads an unknown shadow name as a color until it is registered", () => {
		expect(cn("shadow-sm", "shadow-card")).toBe("shadow-sm shadow-card");
		extendTheme({ shadow: ["card"], text: ["title"] });
		expect(cn("shadow-sm", "shadow-card")).toBe("shadow-card");
		expect(cn("text-sm text-primary", "text-title")).toBe(
			"text-primary text-title",
		);
		expect(cn("shadow-sm", "shadow-primary")).toBe("shadow-sm shadow-primary");
	});
});

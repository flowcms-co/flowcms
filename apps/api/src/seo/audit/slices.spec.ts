import { describe, expect, it } from "vitest";
import { slices } from "./seo-audit.controller";

describe("slices", () => {
    it("never splits a surrogate pair, and joins back to the text", () => {
        const text = "a".repeat(3) + "😀" + "b".repeat(5) + "😀😀";
        for (const size of [2, 3, 4, 5, 7, 65_536]) {
            const parts = [...slices(text, size)];
            expect(parts.join("")).toBe(text);
            expect(Buffer.concat(parts.map((p) => Buffer.from(p))).toString()).toBe(text);
        }
    });
});

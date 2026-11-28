import { describe, expect, it } from "vitest";
import { stringifyChunked } from "./chunked-json";

describe("stringifyChunked", () => {
    it("gives the text JSON.stringify gives", async () => {
        const cases: unknown[] = [
            { a: 1, b: "x\"y", c: [1, undefined, null, () => 1, { d: undefined, e: new Date(0) }], f: undefined, g: { h: [] , i: {} }, n: NaN, big: "é " },
            [], {}, "s", 3, null, [[], [[]]], { only: undefined }, { nested: { toJSON: () => ({ z: 1 }) } },
            Array.from({ length: 5000 }, (_, i) => ({ id: i, t: `title ${i}`, tags: ["a", "b"] })),
        ];
        for (const c of cases) expect(await stringifyChunked(c, 0)).toBe(JSON.stringify(c));
    });
    it("hands the loop back while it works on a big value", async () => {
        const big = Array.from({ length: 50_000 }, (_, i) => ({ id: i, text: "x".repeat(50) }));
        let turns = 0;
        const t = setInterval(() => turns++, 1);
        const raw = await stringifyChunked(big, 2);
        clearInterval(t);
        expect(raw).toBe(JSON.stringify(big));
        expect(turns).toBeGreaterThan(0);
    });
});

import { describe, expect, it, vi } from "vitest";
import { stripNul, stripNulMiddleware } from "./strip-nul";

describe("NUL bytes are stripped from request input", () => {
    it("cleans strings at any depth and leaves everything else alone", () => {
        expect(stripNul({ title: "a\u0000b", n: 3, ok: true, list: ["x\u0000", { deep: "\u0000y" }], none: null })).toEqual({ title: "ab", n: 3, ok: true, list: ["x", { deep: "y" }], none: null });
    });
    it("middleware cleans body and query before the handler runs", () => {
        const req = { body: { title: "T\u0000" }, query: { q: "se\u0000arch", rule: ["r\u0000"] } } as never as { body: { title: string }; query: { q: string; rule: string[] } };
        const next = vi.fn();
        stripNulMiddleware(req as never, {} as never, next);
        expect(req.body.title).toBe("T");
        expect(req.query).toEqual({ q: "search", rule: ["r"] });
        expect(next).toHaveBeenCalled();
    });
});

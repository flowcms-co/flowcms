import { describe, expect, it } from "vitest";
import { ApiTokensService, parseExpiry } from "./api-tokens.service";

describe("parseExpiry", () => {
    const now = new Date("2026-01-10T00:00:00Z");
    it("treats no expiry as never expiring", () => {
        expect(parseExpiry(undefined, now)).toBeNull();
        expect(parseExpiry("", now)).toBeNull();
    });
    it("accepts a future date", () => {
        expect(parseExpiry("2026-02-01T00:00:00Z", now)?.toISOString()).toBe("2026-02-01T00:00:00.000Z");
    });
    it("refuses a past date, the current moment, and an unreadable date", () => {
        expect(() => parseExpiry("2026-01-09T00:00:00Z", now)).toThrow(/future/);
        expect(() => parseExpiry(now.toISOString(), now)).toThrow(/future/);
        expect(() => parseExpiry("next tuesday-ish", now)).toThrow(/valid date/);
    });
});

describe("history name", () => {
    it("is given for the tokens that can write", async () => {
        const rows = ["AGENT", "ADMIN", "CONTENT"].map((type) => ({ name: "City pages script", type }));
        const list = await new ApiTokensService({ apiToken: { findMany: async () => rows } } as never).list("w");
        expect(list.map((t) => t.historyName)).toEqual(["Flow Agent · City pages script", "Flow Agent · City pages script", null]);
    });
});

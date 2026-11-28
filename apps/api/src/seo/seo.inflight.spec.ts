import { afterEach, describe, expect, it, vi } from "vitest";
import { safeFetch } from "../common/ssrf";
import { HostGate, MAX_IN_FLIGHT, politeRequest } from "./polite";
import { SeoService } from "./seo.service";

/* eslint-disable @typescript-eslint/no-explicit-any */
vi.mock("../common/ssrf", async (orig) => ({ ...(await orig<typeof import("../common/ssrf")>()), safeFetch: vi.fn() }));
afterEach(() => vi.mocked(safeFetch).mockReset());
const nap = (ms: number) => new Promise((r) => setTimeout(r, ms));
const fast = { start: 1000, max: 1000 };

describe("at most 2 requests in flight per host", () => {
    it("the gate lets 2 through at once however many callers ask", async () => {
        const gate = new HostGate();
        let now = 0, peak = 0;
        await Promise.all(Array.from({ length: 20 }, () => politeRequest(gate, "x.com", fast, async () => { peak = Math.max(peak, ++now); await nap(3); now--; return { status: 200 }; }) as Promise<{ status: number }>));
        expect(peak).toBe(MAX_IN_FLIGHT);
    });

    it("another host is not held back", async () => {
        const gate = new HostGate();
        const held = [await gate.acquire("a.com"), await gate.acquire("a.com")];
        const other = await Promise.race([gate.acquire("b.com"), nap(50).then(() => null)]);
        expect(other).toBeTypeOf("function");
        held.forEach((r) => r());
    });

    it("a request that throws, or never ends before its timeout, gives its slot back", async () => {
        const gate = new HostGate();
        for (let i = 0; i < 6; i++) await expect(politeRequest(gate, "x.com", fast, async () => { throw new Error("boom"); })).rejects.toThrow("boom");
        // A timed out request rejects from its own timer, which is what an aborted fetch does.
        for (let i = 0; i < 4; i++) await expect(politeRequest(gate, "x.com", fast, () => new Promise<{ status: number }>((_, rej) => setTimeout(() => rej(new Error("aborted")), 5)))).rejects.toThrow("aborted");
        expect(await politeRequest(gate, "x.com", fast, async () => ({ status: 200 }))).toEqual({ status: 200 });
        const r = [await gate.acquire("x.com"), await gate.acquire("x.com")]; // both free again
        r.forEach((f) => f());
    });

    it("an audit run and a crawl at the same time stay at 2 in flight and 3 requests a second", async () => {
        const seo = new SeoService({} as any, null as any, null as any, null as any, { get: async () => null, set: async () => undefined } as any, {} as any);
        let now = 0, peak = 0;
        const starts: number[] = [];
        vi.mocked(safeFetch).mockImplementation(async () => {
            peak = Math.max(peak, ++now);
            starts.push(Date.now());
            try { await nap(40); } finally { now--; }
            return new Response("<html><head><title>T</title></head></html>", { status: 200, headers: { "content-type": "text/html" } });
        });
        const rate = { start: 3, max: 3 };
        const run = Promise.all(Array.from({ length: 6 }, (_, i) => seo.livePage(`https://x.com/a${i}`, rate)));
        const crawl = Promise.all(Array.from({ length: 6 }, (_, i) => (seo as any).fetchHtml(`https://x.com/c${i}`, rate)));
        await Promise.all([run, crawl]);
        expect(peak).toBeLessThanOrEqual(2);
        expect(starts).toHaveLength(12);
        for (let i = 3; i < starts.length; i++) expect(starts[i] - starts[i - 3]).toBeGreaterThanOrEqual(900); // never 4 starts inside a second
    }, 15_000);

    it("the fetch prefix Test button goes through the gate too", async () => {
        const rate = { start: 1000, max: 1000, prefix: "/_audit/abc123" };
        const sitePages = { siteUrl: async () => "https://x.com", crawlRate: async () => rate };
        const seo = new SeoService({} as any, null as any, null as any, null as any, { get: async () => null, set: async () => undefined } as any, sitePages as any);
        vi.mocked(safeFetch).mockImplementation(async () => new Response("<html><head><title>T</title></head></html>", { status: 200, headers: { "content-type": "text/html" } }));
        const acquire = vi.spyOn(HostGate.prototype, "acquire");
        const r: any = await seo.testFetchPrefix("w");
        expect(acquire).toHaveBeenCalledTimes(2); // direct and through the prefix
        expect(r.ok).toBe(true);
        acquire.mockRestore();
    });
});

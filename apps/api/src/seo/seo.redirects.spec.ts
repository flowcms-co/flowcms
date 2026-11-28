import { afterEach, describe, expect, it, vi } from "vitest";
import { safeFetch } from "../common/ssrf";
import { HostGate } from "./polite";
import { SeoService } from "./seo.service";

/* eslint-disable @typescript-eslint/no-explicit-any */
vi.mock("../common/ssrf", async (orig) => ({ ...(await orig<typeof import("../common/ssrf")>()), safeFetch: vi.fn() }));
afterEach(() => vi.mocked(safeFetch).mockReset());

function service() {
    let t = 0;
    const clock = { now: () => t, sleep: async (ms: number) => void (t += ms) };
    const seo = new SeoService({} as any, null as any, null as any, null as any, { get: async () => null, set: async () => undefined } as any, {} as any);
    (seo as any).gate = new HostGate(clock);
    const times: number[] = [];
    // Every path answers 301 to another path, three times over, then the page.
    vi.mocked(safeFetch).mockImplementation(async (raw: string) => {
        times.push(clock.now());
        const u = new URL(raw);
        const n = Number(u.searchParams.get("h") ?? 0);
        if (n < 3) return new Response("", { status: 301, headers: { location: `${u.pathname}?h=${n + 1}` } });
        return new Response("<html><head><title>T</title></head></html>", { status: 200, headers: { "content-type": "text/html" } });
    });
    return { seo, times };
}

describe("redirect hops go through the gate and the budget", () => {
    it("a site that redirects every path stays at 3 requests a second or less", async () => {
        const { seo, times } = service();
        const rate = { start: 2, max: 3, requests: { n: 0, max: 1500 } };
        for (let i = 0; i < 40; i++) { rate.requests.n++; await seo.livePage(`https://x.com/p${i}`, rate); }
        expect(times).toHaveLength(160); // 40 pages, 4 requests each
        for (let i = 3; i < times.length; i++) expect(times[i] - times[i - 3]).toBeGreaterThanOrEqual(1000 - 1); // never 4 requests within a second
        expect(rate.requests.n).toBe(160); // the hops were counted too
    });

    it("stops following redirects when the run budget is spent", async () => {
        const { seo, times } = service();
        const rate = { start: 2, max: 3, requests: { n: 0, max: 10 } };
        const facts: any[] = [];
        for (let i = 0; i < 20; i++) { if (rate.requests.n < rate.requests.max) rate.requests.n++; facts.push(await seo.livePage(`https://x.com/p${i}`, rate)); }
        expect(times.length).toBeLessThanOrEqual(10 + 20); // 20 first requests at most, no hop past the budget
        expect(rate.requests.n).toBeLessThanOrEqual(10);
        expect(facts.some((f) => f.status === 0)).toBe(true);
    });

    it("a spent budget is reported as such, not as a page that did not answer", async () => {
        const { seo } = service();
        const facts: any = await seo.livePage("https://x.com/a", { start: 2, max: 3, requests: { n: 10, max: 10 } });
        expect(facts).toMatchObject({ status: 0, budgetSpent: true });
    });

    it("a cancelled run stops out of the wait before a hop", async () => {
        const { seo } = service();
        await expect(seo.livePage("https://x.com/a", { start: 2, max: 3, stop: () => true })).rejects.toThrow("stopped");
    });
});

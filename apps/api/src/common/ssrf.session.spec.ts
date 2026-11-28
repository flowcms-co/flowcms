import { beforeEach, describe, expect, it, vi } from "vitest";

const dns = vi.hoisted(() => ({ answer: [{ address: "93.184.216.34", family: 4 }] as { address: string; family: number }[] }));
const net = vi.hoisted(() => ({ calls: [] as unknown[], next: null as Response | null }));
vi.mock("node:dns/promises", () => ({ lookup: async () => dns.answer }));
vi.mock("undici", async (orig) => ({
    ...(await orig<typeof import("undici")>()),
    fetch: async (_url: string, init: { dispatcher: unknown }) => { net.calls.push(init.dispatcher); const r = net.next ?? new Response("ok", { status: 200 }); net.next = null; return r; },
}));
import { FetchSession, safeFetch } from "./ssrf";

describe("a keep-alive session", () => {
    beforeEach(() => { net.calls.length = 0; dns.answer = [{ address: "93.184.216.34", family: 4 }]; });

    it("reuses one connection per host while the host resolves to the same public IP", async () => {
        const session = new FetchSession();
        await safeFetch("https://site.test/a", {}, { session });
        await safeFetch("https://site.test/b", {}, { session });
        expect(net.calls).toHaveLength(2);
        expect(net.calls[0]).toBe(net.calls[1]);
        session.close();
    });

    it("still refuses a private address after the connection was reused, and never touches the agent", async () => {
        const session = new FetchSession();
        await safeFetch("https://site.test/a", {}, { session });
        dns.answer = [{ address: "127.0.0.1", family: 4 }]; // the host now answers with a private IP
        await expect(safeFetch("https://site.test/b", {}, { session })).rejects.toThrow(/private|internal|blocked/i);
        dns.answer = [{ address: "169.254.169.254", family: 4 }];
        await expect(safeFetch("https://site.test/c", {}, { session })).rejects.toBeDefined();
        expect(net.calls).toHaveLength(1);
        session.close();
    });

    it("keeps the connection when the host lists its pinned IP among several valid ones", async () => {
        const session = new FetchSession();
        await safeFetch("https://site.test/a", {}, { session });
        dns.answer = [{ address: "93.184.216.40", family: 4 }, { address: "93.184.216.34", family: 4 }];
        await safeFetch("https://site.test/b", {}, { session });
        expect(net.calls[0]).toBe(net.calls[1]);
        dns.answer = [{ address: "93.184.216.40", family: 4 }, { address: "10.0.0.1", family: 4 }]; // one of them private: refused whole
        await expect(safeFetch("https://site.test/c", {}, { session })).rejects.toBeDefined();
        expect(net.calls).toHaveLength(2);
        session.close();
    });

    it("pins a new connection when a public host moves to another public IP", async () => {
        const session = new FetchSession();
        await safeFetch("https://site.test/a", {}, { session });
        dns.answer = [{ address: "93.184.216.35", family: 4 }];
        await safeFetch("https://site.test/b", {}, { session });
        expect(net.calls[0]).not.toBe(net.calls[1]);
        session.close();
    });

    it("refuses a body over maxBytes while it streams, without reading the rest", async () => {
        let pulled = 0;
        const body = new ReadableStream<Uint8Array>({ pull(c) { pulled++; c.enqueue(new Uint8Array(1000)); } });
        net.next = new Response(body, { status: 200 });
        await expect(safeFetch("https://site.test/a", {}, { maxBytes: 5000 })).rejects.toThrow(/too large/);
        expect(pulled).toBeLessThan(20); // stopped near the cap, not at the end of an endless body
        expect(await (await safeFetch("https://site.test/a", {}, { maxBytes: 5 })).text()).toBe("ok");
    });
});

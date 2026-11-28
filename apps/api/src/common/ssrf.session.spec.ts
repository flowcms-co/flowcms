import { beforeEach, describe, expect, it, vi } from "vitest";

const dns = vi.hoisted(() => ({ answer: [{ address: "93.184.216.34", family: 4 }] as { address: string; family: number }[] }));
const net = vi.hoisted(() => ({ calls: [] as unknown[] }));
vi.mock("node:dns/promises", () => ({ lookup: async () => dns.answer }));
vi.mock("undici", async (orig) => ({
    ...(await orig<typeof import("undici")>()),
    fetch: async (_url: string, init: { dispatcher: unknown }) => { net.calls.push(init.dispatcher); return new Response("ok", { status: 200 }); },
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

    it("pins a new connection when a public host moves to another public IP", async () => {
        const session = new FetchSession();
        await safeFetch("https://site.test/a", {}, { session });
        dns.answer = [{ address: "93.184.216.35", family: 4 }];
        await safeFetch("https://site.test/b", {}, { session });
        expect(net.calls[0]).not.toBe(net.calls[1]);
        session.close();
    });

    it("refuses a body over maxBytes", async () => {
        await expect(safeFetch("https://site.test/a", {}, { maxBytes: 1 })).rejects.toThrow(/too large/);
    });
});

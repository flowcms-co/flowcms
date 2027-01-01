import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { WebhooksService } from "./webhooks.service";

const fetches = vi.hoisted(() => ({ ok: true, now: 0, most: 0, n: 0, slow: 0 }));
vi.mock("../common/ssrf", () => ({
    assertPublicUrl: async () => undefined,
    safeFetch: async () => {
        fetches.n++;
        fetches.most = Math.max(fetches.most, ++fetches.now);
        await new Promise((r) => (fetches.slow ? setTimeout(r, fetches.slow) : setImmediate(r)));
        fetches.now--;
        if (!fetches.ok) throw new Error("connection refused");
        return { ok: true, status: 200, text: async () => "" };
    },
}));

function setup() {
    const rows: { success: boolean; responseBody: string }[] = [];
    const prisma = {
        webhook: { findMany: async () => [{ id: "h", url: "https://site.test/hook", events: ["content.published"], secret: null }] },
        webhookDelivery: { create: async ({ data }: { data: (typeof rows)[number] }) => void rows.push(data) },
    };
    return { rows, hooks: new WebhooksService(prisma as never, { enabled: false, client: null } as never) };
}

describe("thousands of webhooks at once, without Redis", () => {
    beforeEach(() => Object.assign(fetches, { ok: true, now: 0, most: 0, n: 0, slow: 0 }));
    afterEach(() => vi.useRealTimers());

    it("sends them all, ten at a time", async () => {
        const { rows, hooks } = setup();
        for (let i = 0; i < 3000; i++) await hooks.dispatch("w", "content.published", { id: i });
        await expect.poll(() => rows.length, { timeout: 10_000 }).toBe(3000);
        expect(rows.every((r) => r.success)).toBe(true);
        expect(fetches.most).toBeLessThanOrEqual(10);
    });

    it("holds the writer back when the endpoint works but is slow", async () => {
        const { rows, hooks } = setup();
        fetches.slow = 20;
        let most = 0;
        for (let i = 0; i < 2500; i++) {
            await hooks.room();
            await hooks.dispatch("w", "content.published", { id: i });
            most = Math.max(most, i + 1 - rows.length);
        }
        expect(most).toBeLessThanOrEqual(2020);
        await expect.poll(() => rows.length, { timeout: 15_000 }).toBe(2500);
        expect(rows.every((r) => r.success)).toBe(true);
    }, 30_000);

    it("does not let an endpoint that is down hold up the rest, and records what was not sent", async () => {
        const { rows, hooks } = setup();
        fetches.ok = false;
        await Promise.all(Array.from({ length: 4000 }, (_, i) => hooks.dispatch("w", "content.published", { id: i })));
        await hooks.room();
        await expect.poll(() => rows.length, { timeout: 10_000 }).toBe(4000);
        const skipped = rows.filter((r) => r.responseBody.startsWith("Not sent"));
        expect(skipped.length).toBeGreaterThan(1000);
        expect(fetches.n).toBe(4000 - skipped.length);
    });

    it("holds a limited number of retries when an endpoint fails as fast as entries are published", async () => {
        const { rows, hooks } = setup();
        fetches.ok = false;
        for (let i = 1; i <= 2500; i++) {
            await hooks.dispatch("w", "content.published", { id: i });
            if (i % 50 === 0) await expect.poll(() => rows.length, { interval: 1, timeout: 5_000 }).toBeGreaterThanOrEqual(i); // never a queue
        }
        expect((hooks as unknown as { retrying: number }).retrying).toBeLessThanOrEqual(2_010);
    }, 30_000);
});

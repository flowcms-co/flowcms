import { beforeEach, describe, expect, it, vi } from "vitest";
import { forgetWorkspaceZone } from "../common/workspace-day";
import { UsageService } from "./usage.service";

const rec = (createdAt: string) => ({ provider: "p", feature: "f", userId: null, totalTokens: 10, costUsd: null, createdAt: new Date(createdAt) });

const serviceFor = (timezone: string, records: ReturnType<typeof rec>[]) =>
    new UsageService({
        workspace: { findUnique: vi.fn(async () => ({ timezone })) },
        usageRecord: { findMany: vi.fn(async () => records) },
        user: { findMany: vi.fn(async () => []) },
    } as never);

beforeEach(() => forgetWorkspaceZone());

describe("usage daily series", () => {
    // 02:00Z on Jun 17 is still the evening of Jun 16 in New York.
    const records = [rec("2026-06-17T02:00:00Z"), rec("2026-06-17T15:00:00Z")];

    it("counts days on the workspace's calendar", async () => {
        const out = await serviceFor("America/New_York", records).summary("w1");
        expect(out.daily).toEqual([{ date: "2026-06-16", calls: 1, tokens: 10 }, { date: "2026-06-17", calls: 1, tokens: 10 }]);
    });

    it("keeps UTC days for a UTC workspace", async () => {
        const out = await serviceFor("UTC", records).summary("w1");
        expect(out.daily).toEqual([{ date: "2026-06-17", calls: 2, tokens: 20 }]);
    });
});

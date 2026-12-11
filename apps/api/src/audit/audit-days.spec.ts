import { describe, expect, it, vi } from "vitest";
import { AuditService } from "./audit.service";
import { forgetWorkspaceZone } from "../common/workspace-day";

function run(tz: string, filter: { from?: string; to?: string }) {
    forgetWorkspaceZone();
    const findMany = vi.fn(async (..._a: unknown[]) => []);
    const prisma = { workspace: { findUnique: async () => ({ timezone: tz }) }, auditLog: { findMany, count: async () => 0 }, apiToken: { findMany: async () => [] } };
    const audit = new AuditService(prisma as never, {} as never, {} as never, {} as never);
    return audit.list("w-" + tz, filter).then(() => (findMany.mock.calls[0][0] as { where: { createdAt: { gte?: Date; lte?: Date } } }).where.createdAt);
}

describe("activity filter days follow the workspace zone", () => {
    it("New York winter day is 05:00Z to 04:59:59.999Z", async () => {
        const r = await run("America/New_York", { from: "2026-12-11", to: "2026-12-11" });
        expect(r.gte!.toISOString()).toBe("2026-12-11T05:00:00.000Z");
        expect(r.lte!.toISOString()).toBe("2026-12-12T04:59:59.999Z");
    });
    it("New York summer day is 04:00Z", async () => {
        const r = await run("America/New_York", { from: "2026-07-01", to: "2026-07-01" });
        expect(r.gte!.toISOString()).toBe("2026-07-01T04:00:00.000Z");
        expect(r.lte!.toISOString()).toBe("2026-07-02T03:59:59.999Z");
    });
    it("UTC stays as before and a full timestamp is untouched", async () => {
        const r = await run("UTC", { from: "2026-12-11", to: "2026-12-11T10:00:00.000Z" });
        expect(r.gte!.toISOString()).toBe("2026-12-11T00:00:00.000Z");
        expect(r.lte!.toISOString()).toBe("2026-12-11T10:00:00.000Z");
    });
});

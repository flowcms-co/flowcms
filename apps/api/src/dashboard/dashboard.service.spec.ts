import { describe, expect, it, vi } from "vitest";
import { DashboardService } from "./dashboard.service";
import { Prisma } from "@flowcms/db";
import type { AuthUser } from "../auth/types";

const user = (permissions: string[], allowedTypeIds: string[] = []) =>
    ({ id: "u1", workspaceId: "w1", role: { id: "r", key: "custom", name: "Custom", permissions, dashboard: null, lockSeoMeta: false, allowedTypeIds } }) as unknown as AuthUser;

function setup(rbacAllowed: string[] | null = null) {
    const prisma = {
        workspace: { findUnique: vi.fn().mockResolvedValue({ defaultWeeklyGoal: 3, authorMode: "creator", timezone: "UTC", locales: ["en", "fr"] }) },
        contentType: { findMany: vi.fn().mockResolvedValue([{ id: "t1", name: "Blog" }]) },
        membership: { findFirst: vi.fn().mockResolvedValue(null), findMany: vi.fn().mockResolvedValue([]) },
        usageRecord: { count: vi.fn().mockResolvedValue(0) },
        auditLog: { findMany: vi.fn().mockResolvedValue([]) },
        contentEntry: {
            // approved drafts of live pages
            count: vi.fn().mockResolvedValueOnce(2),
            findMany: vi.fn().mockResolvedValue([]),
        },
        $queryRaw: vi.fn().mockResolvedValue([]),
    };
    const cache = { wrap: (_k: string, _t: number, fn: () => unknown) => fn() };
    const lists = { statusCounts: vi.fn().mockResolvedValue({ APPROVED: 1, PUBLISHED: 7 }) };
    const rbac = { allowedTypeIds: vi.fn().mockResolvedValue(rbacAllowed), stripLockedFields: vi.fn() };
    return { prisma, lists, service: new DashboardService(prisma as never, cache as never, lists as never, rbac as never) };
}

describe("DashboardService.summary", () => {
    it("counts approved drafts of live pages as ready to publish", async () => {
        const { service, prisma } = setup();
        const s = await service.summary(user(["content.read", "content.publish"]));
        expect(s.pipeline).toEqual({ draft: 0, review: 0, approved: 3, scheduled: 0, published: 7 });
        expect(prisma.contentEntry.count).toHaveBeenLastCalledWith({ where: { workspaceId: "w1", status: "PUBLISHED", draftData: { not: Prisma.DbNull }, draftApproved: true } });
        expect(s.perLocale).toBe(true);
    });

    it("keeps workspace-wide sections from roles that cannot publish, and never sends the team", async () => {
        const { service, prisma } = setup();
        const s = await service.summary(user(["content.read"]));
        expect(s).toMatchObject({ pipeline: null, activity: null, calendar: null });
        expect(s).not.toHaveProperty("team");
        expect(s.my).toBeDefined();
        expect(prisma.auditLog.findMany).not.toHaveBeenCalled();
    });

    it("limits every query to the content types the role allows", async () => {
        const { service, prisma, lists } = setup(["t1"]);
        await service.summary(user(["*"], ["t1"]));
        const scoped = { in: ["t1"] };
        expect(lists.statusCounts).toHaveBeenCalledWith("w1", ["t1"]);
        expect(prisma.contentEntry.count.mock.calls[0][0].where.contentTypeId).toEqual(scoped);
        // The person's own figures are raw SQL: each one carries the allowed types.
        for (const [, ...values] of prisma.$queryRaw.mock.calls) expect(JSON.stringify(values)).toContain('["t1"]');
        for (const [arg] of prisma.contentEntry.findMany.mock.calls) if (!arg.where.id) expect(arg.where.contentTypeId).toEqual(scoped);
    });

    it("asks the database for this week's calendar only", async () => {
        const { service, prisma } = setup();
        await service.summary(user(["*"]));
        const [due, out] = prisma.contentEntry.findMany.mock.calls.map(([a]) => a.where).filter((w) => w.scheduledAt || w.publishedAt);
        expect(due.scheduledAt.gte).toBeInstanceOf(Date);
        expect(+due.scheduledAt.lt - +due.scheduledAt.gte).toBe(7 * 86_400_000);
        expect(out).toMatchObject({ status: "PUBLISHED", publishedAt: due.scheduledAt });
    });
});

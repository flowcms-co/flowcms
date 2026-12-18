import { describe, expect, it, vi } from "vitest";
import { ContentSchedulerService } from "./content-scheduler.service";

describe("ContentSchedulerService.publishDue", () => {
    it("clears the schedule on publish, keeps the first publish date and records the event", async () => {
        const scheduledAt = new Date("2026-10-05T09:00:00Z");
        const first = new Date("2026-09-01T09:00:00Z");
        const update = vi.fn().mockResolvedValue({});
        const create = vi.fn().mockResolvedValue({});
        const prisma = {
            contentEntry: {
                findMany: vi.fn().mockResolvedValue([{ id: "e1", slug: "s", workspaceId: "w1", scheduledAt, publishedAt: null, firstPublishedAt: first, contentType: { apiId: "blog" } }]),
                update,
            },
            auditLog: { create, findFirst: vi.fn().mockResolvedValue({ actorName: "Alice", userId: "u1" }) },
            contentVersion: { findFirst: vi.fn().mockResolvedValue({ versionNumber: 4 }), create: vi.fn().mockResolvedValue({}) },
        };
        const service = new ContentSchedulerService(
            prisma as never,
            { tryAcquire: vi.fn().mockResolvedValue(true) } as never,
            { dispatch: vi.fn() } as never,
            { delByPrefix: vi.fn() } as never,
        );
        expect(await service.publishDue()).toBe(1);
        expect(update).toHaveBeenCalledWith({ where: { id: "e1" }, data: { status: "PUBLISHED", publishedAt: scheduledAt, firstPublishedAt: first, scheduledAt: null } });
        expect(create.mock.calls[0][0].data).toMatchObject({ action: "content.publish", userId: null, resourceId: "e1", actorName: "Scheduled publish", versionBefore: 4, versionAfter: 5 });
        expect(create.mock.calls[0][0].data.metadata).toMatchObject({ onSchedule: true, scheduledBy: "Alice", scheduledById: "u1" });
        expect(prisma.contentVersion.create.mock.calls[0][0].data).toMatchObject({ versionNumber: 5, label: "published", note: "scheduled publish" });
    });

    it("publishes the pending draft of a live entry that was scheduled", async () => {
        const update = vi.fn().mockResolvedValue({});
        const prisma = {
            contentEntry: {
                findMany: vi.fn().mockResolvedValue([{ id: "e2", slug: "s", workspaceId: "w1", data: { a: 1 }, draftData: { a: 2 }, scheduledAt: new Date("2026-10-05T09:00:00Z"), publishedAt: null, firstPublishedAt: null, contentType: { apiId: "blog" } }]),
                update,
            },
            auditLog: { create: vi.fn().mockResolvedValue({}), findFirst: vi.fn().mockResolvedValue(null) },
            contentVersion: { findFirst: vi.fn().mockResolvedValue(null), create: vi.fn().mockResolvedValue({}) },
        };
        const service = new ContentSchedulerService(prisma as never, { tryAcquire: vi.fn().mockResolvedValue(true) } as never, { dispatch: vi.fn() } as never, { delByPrefix: vi.fn() } as never);
        expect(await service.publishDue()).toBe(1);
        const data = update.mock.calls[0][0].data;
        expect(data).toMatchObject({ status: "PUBLISHED", data: { a: 2 }, draftApproved: false });
        expect(data).toHaveProperty("draftData");
        expect(prisma.contentVersion.create.mock.calls[0][0].data.data).toEqual({ a: 2 });
    });

    it("one failing entry does not stop the others", async () => {
        const update = vi.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValue({});
        const row = (id: string) => ({ id, slug: id, workspaceId: "w1", data: {}, draftData: null, scheduledAt: new Date(), publishedAt: null, firstPublishedAt: null, contentType: { apiId: "blog" } });
        const prisma = {
            contentEntry: { findMany: vi.fn().mockResolvedValue([row("a"), row("b")]), update },
            auditLog: { create: vi.fn().mockResolvedValue({}), findFirst: vi.fn().mockResolvedValue(null) },
            contentVersion: { findFirst: vi.fn().mockResolvedValue(null), create: vi.fn().mockResolvedValue({}) },
        };
        const service = new ContentSchedulerService(prisma as never, { tryAcquire: vi.fn().mockResolvedValue(true) } as never, { dispatch: vi.fn() } as never, { delByPrefix: vi.fn() } as never);
        expect(await service.publishDue()).toBe(1);
    });
});

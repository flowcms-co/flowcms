import { describe, expect, it, vi } from "vitest";
import { BadRequestException } from "@nestjs/common";
import { ContentEntriesService } from "./content-entries.service";
import { assertValidSlug } from "./slug-rules";

const FUTURE = new Date(Date.now() + 86_400_000).toISOString();
const PAST = new Date(Date.now() - 86_400_000).toISOString();
const PUBLISHER = ["content.publish"];

function setup(row: Record<string, unknown> = {}) {
    const entry: Record<string, unknown> = {
        id: "e1", workspaceId: "w1", contentTypeId: "t1", slug: "old", locale: "en", status: "DRAFT", data: { title: "T", slug: "old" }, draftData: null, draftApproved: false,
        authorId: null, lastEditorId: null, authorOverrideId: null, publishedAt: null, scheduledAt: null, firstPublishedAt: null,
        contentType: { id: "t1", name: "Pages", apiId: "pages", schema: { fields: [] } }, ...row,
    };
    const update = vi.fn(async ({ data }: { data: Record<string, unknown> }) => Object.assign(entry, data));
    const slugHit = { current: null as unknown };
    const prisma = {
        contentEntry: { findFirst: vi.fn(async (a: { where: { slug?: string } }) => (a.where.slug ? slugHit.current : entry)), findFirstOrThrow: vi.fn(async () => entry), findUnique: vi.fn(async () => entry), findMany: vi.fn(async () => [entry]), update },
        contentType: { findMany: vi.fn(async () => []), findFirst: vi.fn(async () => ({ id: "t1", schema: { fields: [] }, workspaceId: "w1" })) },
        contentVersion: { findFirst: vi.fn(async () => null), create: vi.fn(async () => ({ versionNumber: 1 })), count: vi.fn(async () => 0), deleteMany: vi.fn(async () => ({})) },
        contentReview: { count: vi.fn(async () => 0), deleteMany: vi.fn(async () => ({})), findMany: vi.fn(async () => []) },
        workspace: { findUnique: vi.fn(async () => ({ locales: ["en", "fr"] })) },
        user: { findUnique: vi.fn(async () => null) },
        auditLog: { create: vi.fn(async () => ({})), findMany: vi.fn(async () => []) },
        $executeRaw: vi.fn(async () => 0),
        $transaction: vi.fn(async (f: unknown) => (f as (t: unknown) => unknown)(prisma)),
    };
    const noop = vi.fn(async () => undefined);
    const svc = new ContentEntriesService(prisma as never, { delByPrefix: noop } as never, { create: noop } as never, { dispatch: noop } as never, { dispatch: noop } as never, { runBeforeSave: async (_w: string, c: { data: unknown }) => c.data } as never, { syncEntry: noop } as never, undefined, undefined, undefined, undefined);
    return { svc, prisma, update, slugHit };
}

describe("scheduling input", () => {
    it("rejects an invalid date, a past date, and SCHEDULED with no date", async () => {
        const { svc } = setup();
        await expect(svc.update("w1", "e1", { scheduledAt: "not-a-date" }, "u1", undefined, PUBLISHER)).rejects.toThrow(BadRequestException);
        await expect(svc.update("w1", "e1", { status: "SCHEDULED", scheduledAt: PAST }, "u1", undefined, PUBLISHER)).rejects.toThrow(/future/);
        await expect(svc.update("w1", "e1", { status: "SCHEDULED" }, "u1", undefined, PUBLISHER)).rejects.toThrow(/scheduledAt/);
    });
    it("accepts a future date", async () => {
        const { svc, update } = setup();
        await svc.update("w1", "e1", { status: "SCHEDULED", scheduledAt: FUTURE }, "u1", undefined, PUBLISHER);
        expect(update).toHaveBeenCalled();
    });
});

describe("slug writes", () => {
    it("assertValidSlug rejects clearly broken slugs and keeps lowercase-hyphen and nested ones", () => {
        for (const bad of ["", "a b", "a?b", "a#b", "a\\b", "a..b", "<x>", "a\u0001", "x".repeat(201)]) expect(() => assertValidSlug(bad), bad).toThrow(BadRequestException);
        for (const ok of ["plumbing-repair", "Mixed-Case", "services/water-damage"]) expect(() => assertValidSlug(ok)).not.toThrow();
    });
    it("PATCH {data:{slug}} goes through the taken check", async () => {
        const { svc, slugHit, update } = setup();
        slugHit.current = { id: "other" };
        await expect(svc.update("w1", "e1", { data: { slug: "taken" } }, "u1")).rejects.toThrow(/already used/);
        expect(update).not.toHaveBeenCalled();
    });
    it("PATCH {data:{slug}} moves the slug column and data.slug together", async () => {
        const { svc, update } = setup();
        await svc.update("w1", "e1", { data: { slug: "fresh" } }, "u1");
        const written = update.mock.calls[0][0].data as { slug: string; data: { slug: string } };
        expect(written.slug).toBe("fresh");
        expect(written.data.slug).toBe("fresh");
    });
    it("takes the entry lock and the slug lock for a slug change", async () => {
        const { svc, prisma } = setup();
        await svc.update("w1", "e1", { slug: "fresh" }, "u1");
        expect(prisma.$executeRaw).toHaveBeenCalledTimes(2);
    });
    it("create refuses a locale the workspace has not enabled and a bad slug", async () => {
        const { svc } = setup();
        await expect(svc.create("w1", "u1", { contentTypeId: "t1", title: "x", locale: "de" })).rejects.toThrow(/Unknown locale/);
        await expect(svc.create("w1", "u1", { contentTypeId: "t1", title: "x", slug: "a b" })).rejects.toThrow(/slug/);
    });
});

describe("concurrent edits", () => {
    it("every update runs inside one transaction that takes the per-entry lock first", async () => {
        const { svc, prisma } = setup();
        await svc.update("w1", "e1", { data: { a: 1 } }, "u1");
        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
        expect(prisma.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(prisma.contentEntry.findFirst.mock.invocationCallOrder[0]);
    });
});

import { describe, expect, it, vi } from "vitest";
import { BadRequestException, ConflictException } from "@nestjs/common";
import { ContentTypesService } from "./content-types.service";

/* eslint-disable @typescript-eslint/no-explicit-any */
function service(entries = 0) {
    const row = { id: "t1", workspaceId: "w", name: "City", apiId: "city", pluralApiId: "cities", kind: "COLLECTION", draftAndPublish: true, schema: { fields: [] }, _count: { entries } };
    const prisma = {
        contentType: { findFirst: async () => row, create: vi.fn(async ({ data }: any) => ({ ...row, ...data })), update: async ({ data }: any) => ({ ...row, ...data }), delete: vi.fn(async () => row), findUnique: async () => null, findMany: async () => [] },
        contentEntry: { count: vi.fn(async () => entries) },
        $transaction: async (ops: any) => (Array.isArray(ops) ? Promise.all(ops) : ops(prisma)),
    };
    return { svc: new ContentTypesService(prisma as any, { del: vi.fn() } as any), prisma };
}

describe("deleting a content type that has entries", () => {
    it("is a 409 with the count until confirm is sent", async () => {
        const { svc, prisma } = service(12);
        const err = await svc.remove("w", "t1").catch((e) => e);
        expect(err).toBeInstanceOf(ConflictException);
        expect(err.getResponse()).toMatchObject({ code: "CONFIRM_REQUIRED", entries: 12 });
        expect(prisma.contentType.delete).not.toHaveBeenCalled();
        await svc.remove("w", "t1", true);
        expect(prisma.contentType.delete).toHaveBeenCalled();
    });
    it("needs no confirm when the type is empty", async () => {
        const { svc, prisma } = service(0);
        await svc.remove("w", "t1");
        expect(prisma.contentType.delete).toHaveBeenCalled();
    });
});

describe("content type input is checked", () => {
    const f = (name: string, type = "Text") => ({ name, type });
    it.each([
        ["fields not an array", "Pages", { fields: "oops" }],
        ["unknown field type", "Pages", { fields: [f("a", "Banana")] }],
        ["empty field name", "Pages", { fields: [f("  ")] }],
        ["duplicate field names", "Pages", { fields: [f("Title"), f("title")] }],
        ["empty type name", "  ", { fields: [] }],
    ])("create refuses %s", async (_n, name, schema) => {
        const { svc } = service();
        await expect(svc.create("w", { name, schema } as any)).rejects.toThrow(BadRequestException);
    });
    it("update refuses the same, and accepts a valid schema", async () => {
        const { svc } = service();
        await expect(svc.update("w", "t1", { schema: { fields: [f("a", "Banana")] } } as any)).rejects.toThrow(BadRequestException);
        await expect(svc.update("w", "t1", { name: "" } as any)).rejects.toThrow(BadRequestException);
        await svc.update("w", "t1", { schema: { fields: [f("a"), f("b", "Rich text")] } } as any);
    });
});

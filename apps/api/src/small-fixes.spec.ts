import { describe, expect, it, vi } from "vitest";
import { BadRequestException, ConflictException, NotFoundException } from "@nestjs/common";
import { relay } from "./billing/billing.service";
import { JobsController } from "./jobs/jobs.controller";
import { ChatService } from "./chat/chat.service";
import { WebhooksService } from "./webhooks/webhooks.service";
import { AssetsService } from "./assets/assets.service";
import { WorkspaceController } from "./workspace/workspace.controller";

describe("billing relay", () => {
    it("never passes an upstream 401 through, and a missing subscription is a 404", () => {
        expect(relay(401, { error: "bad token" }).status).toBe(502);
        expect(relay(400, { error: "No Stripe subscription for this install." }).status).toBe(404);
        expect(relay(200, { ok: 1 })).toEqual({ status: 200, data: { ok: 1 } });
        expect(relay(400, { error: "other" }).status).toBe(400);
    });
});

describe("jobs", () => {
    it("an unknown id is a 404", async () => {
        const c = new JobsController({ get: async () => null } as never);
        await expect(c.get({ workspaceId: "w", id: "u" } as never, "nope")).rejects.toThrow(NotFoundException);
    });
});

describe("chat channel list key", () => {
    it("is plain ASCII lastAt", async () => {
        const prisma = {
            chatChannel: { findFirst: async () => null, findMany: async () => [{ id: "c", name: "n", kind: "GROUP", isPrivate: false, _count: { members: 1 }, messages: [{ body: "hi", createdAt: new Date(0) }] }], findUnique: async () => null, create: async () => ({ id: "c", name: "n", kind: "GROUP", isPrivate: false }) },
            channelMember: { findMany: async () => [] },
        };
        const svc = new ChatService(prisma as never, {} as never, {} as never);
        const made = (await svc.createChannel("w", "u", { name: "n" })) as Record<string, unknown>;
        expect(Object.keys(made)).toContain("lastAt");
        expect(Object.keys(made).every((k) => /^[\x20-\x7e]+$/.test(k))).toBe(true);
    });
});

describe("webhook test on a disabled webhook", () => {
    it("is a 409 and sends nothing", async () => {
        const prisma = { webhook: { findFirst: async () => ({ id: "h", enabled: false }) } };
        const svc = new WebhooksService(prisma as never, {} as never);
        const deliver = vi.spyOn(svc as never, "deliver" as never);
        await expect(svc.test("w", "h")).rejects.toThrow(ConflictException);
        expect(deliver).not.toHaveBeenCalled();
    });
});

describe("asset edits", () => {
    function assets(filename = "x.webp") {
        const prisma = {
            media: { findFirst: vi.fn(async () => ({ id: "m", workspaceId: "w", filename, url: "/media/k.webp", mimeType: "image/webp" })), findMany: vi.fn(async () => []), update: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({ id: "m", filename, url: "/media/k.webp", mimeType: "image/webp", createdAt: new Date(0), ...data })) },
            $queryRaw: vi.fn(async () => []),
        };
        return { svc: new AssetsService(prisma as never, {} as never, { publicUrl: (k: string) => k } as never), prisma };
    }
    it("a folder with .. or a leading / is a 400", async () => {
        const { svc, prisma } = assets();
        await expect(svc.update("w", "m", { folder: "../etc" })).rejects.toThrow(BadRequestException);
        await expect(svc.update("w", "m", { folder: "/abs" })).rejects.toThrow(BadRequestException);
        expect(prisma.media.update).not.toHaveBeenCalled();
    });
    it("renaming to another media extension does not double it", async () => {
        const { svc, prisma } = assets("x.webp");
        await svc.update("w", "m", { filename: "x.png" });
        expect((prisma.media.update.mock.calls[0][0] as { data: { filename: string } }).data.filename).toBe("x.webp");
    });
});

describe("workspace defaultLocale", () => {
    it("one the workspace does not have is a 400", async () => {
        const prisma = { workspace: { findUniqueOrThrow: async () => ({ locales: ["en", "fr"] }), update: vi.fn(async () => ({})) } };
        const c = new WorkspaceController(prisma as never);
        await expect(c.update({ workspaceId: "w" } as never, { defaultLocale: "de" } as never)).rejects.toThrow(/defaultLocale/);
    });
});

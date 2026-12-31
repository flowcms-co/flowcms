import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "@flowcms/db";
import { PublishMailService } from "./publish-mail.service";
import { AuthService } from "../auth/auth.service";

/** The publish summary's queries against a live Postgres (gated on RUN_DB_TESTS). */
const RUN = process.env.RUN_DB_TESTS === "1";
const uniq = () => Math.random().toString(36).slice(2, 10);

describe.skipIf(!RUN)("publish summary email (integration)", () => {
    const prisma = new PrismaClient();
    const send = vi.fn<(w: string, key: string, to: string, vars: Record<string, string>) => Promise<{ sent: boolean }>>(async () => ({ sent: true }));
    const service = new PublishMailService(prisma as never, { sendTemplate: send } as never, { tryAcquire: async () => true } as never);
    let workspaceId = "";
    let userId = "";
    let quietId = "";

    beforeAll(async () => {
        const id = uniq();
        workspaceId = (await prisma.workspace.create({ data: { name: `ws ${id}`, slug: `ws-${id}` } })).id;
        const role = await prisma.role.create({ data: { workspaceId, key: "admin", name: "Admin", permissions: ["content.read"] } });
        userId = (await prisma.user.create({ data: { email: `${id}@example.com`, notificationPrefs: { n7: true } } })).id;
        quietId = (await prisma.user.create({ data: { email: `q-${id}@example.com` } })).id;
        await prisma.membership.create({ data: { workspaceId, userId, roleId: role.id } });
        await prisma.membership.create({ data: { workspaceId, userId: quietId, roleId: role.id, publishMailAt: new Date() } });
    });
    afterAll(async () => {
        await prisma.workspace.delete({ where: { id: workspaceId } }).catch(() => undefined);
        await prisma.user.deleteMany({ where: { id: { in: [userId, quietId] } } }).catch(() => undefined);
        await prisma.$disconnect();
    });

    it("mails the opted-in member once, and clears a switched-off member's position", async () => {
        const start = Date.now();
        await prisma.membership.updateMany({ where: { userId }, data: { publishMailAt: new Date(start - 3_600_000) } });
        const at = new Date(start - 20 * 60_000);
        const row = (resourceId: string, action: string, metadata?: object) => ({ workspaceId, action, resource: "ContentEntry", resourceId, title: resourceId, createdAt: at, metadata });
        await prisma.auditLog.createMany({
            data: [
                row("a", "content.publish"),
                row("a", "content.publish"),
                row("b", "content.restore", { mode: "publish" }),
                row("c", "content.restore", { mode: "draft" }),
                row("d", "content.restore", { denied: true }),
                row("e", "content.edit"),
            ],
        });
        await service.run(new Date(start));
        await service.run(new Date(start + 60_000));
        expect(send).toHaveBeenCalledOnce();
        expect(send.mock.calls[0][3].count).toBe("2");
        const quiet = await prisma.membership.findFirstOrThrow({ where: { userId: quietId } });
        expect(quiet.publishMailAt).toBeNull();
    });

    it("saves one switch without touching the others, and starts the summary at switch-on", async () => {
        const auth = new AuthService(prisma as never, {} as never, {} as never, {} as never);
        await auth.setNotificationPrefs(userId, { n1: false });
        await auth.setNotificationPrefs(userId, { n7: false });
        expect((await prisma.membership.findFirstOrThrow({ where: { userId } })).publishMailAt).toBeNull();
        await auth.setNotificationPrefs(userId, { n7: true });
        expect((await prisma.membership.findFirstOrThrow({ where: { userId } })).publishMailAt).not.toBeNull();
        expect((await prisma.user.findUniqueOrThrow({ where: { id: userId } })).notificationPrefs).toEqual({ n1: false, n7: true });
        await expect(auth.setNotificationPrefs(userId, { n1: true, n2: true })).rejects.toThrow("Reload");
    });
});

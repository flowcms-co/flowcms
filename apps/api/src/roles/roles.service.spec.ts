import { describe, expect, it, vi } from "vitest";
import { PERMISSIONS } from "@flowcms/shared";
import { BadRequestException, ConflictException } from "@nestjs/common";
import { RolesService } from "./roles.service";

let clash: unknown = null;
function setup(existing: { key: string; permissions: string[] } = { key: "custom_x", permissions: [PERMISSIONS.CONTENT_READ] }) {
    clash = null;
    const prisma = {
        role: {
            findUnique: vi.fn(async () => null),
            findFirst: vi.fn(async (a: { where: { id?: unknown; name?: unknown } }) =>
                a.where.name ? clash : { id: "r1", ...existing, name: "X", description: null, dashboard: "editor", lockSeoMeta: false, allowedTypeIds: [] },
            ),
            create: vi.fn(async () => ({ id: "r1", key: "custom_x" })),
            update: vi.fn(async () => ({})),
        },
    };
    return { svc: new RolesService(prisma as never), prisma };
}

describe("role permissions", () => {
    it("refuses unknown permission keys", async () => {
        const { svc, prisma } = setup();
        await expect(svc.create("w1", { name: "X", permissions: ["content.read", "root.everything"] } as never, "super_admin")).rejects.toThrow(/Unknown permission/);
        expect(prisma.role.create).not.toHaveBeenCalled();
    });

    it('only a Super Admin may grant "*"', async () => {
        const { svc, prisma } = setup();
        await expect(svc.create("w1", { name: "X", permissions: ["*"] } as never, "admin")).rejects.toThrow(/Only a Super Admin/);
        await expect(svc.update("w1", "r1", { permissions: ["*"] } as never, "admin")).rejects.toThrow(/Only a Super Admin/);
        expect(prisma.role.update).not.toHaveBeenCalled();
        await svc.create("w1", { name: "X", permissions: ["*"] } as never, "super_admin");
        expect(prisma.role.create).toHaveBeenCalled();
    });

    it("accepts catalog keys from anyone with roles.manage", async () => {
        const { svc, prisma } = setup();
        await svc.update("w1", "r1", { permissions: [PERMISSIONS.CONTENT_READ, PERMISSIONS.MEDIA_MANAGE] } as never, "admin", [PERMISSIONS.CONTENT_READ, PERMISSIONS.MEDIA_MANAGE]);
        expect(prisma.role.update).toHaveBeenCalled();
    });
});

describe("role privilege escalation and validation", () => {
    const actor = [PERMISSIONS.ROLES_MANAGE, PERMISSIONS.CONTENT_READ];

    it("blocks granting a permission the actor does not hold (create and patch)", async () => {
        const { svc, prisma } = setup();
        await expect(svc.create("w1", { name: "X", permissions: [PERMISSIONS.BILLING_MANAGE] } as never, "admin", actor)).rejects.toThrow(/don't have/);
        await expect(svc.update("w1", "r1", { permissions: [PERMISSIONS.CONTENT_READ, PERMISSIONS.USERS_MANAGE] } as never, "admin", actor)).rejects.toThrow(/don't have/);
        expect(prisma.role.create).not.toHaveBeenCalled();
        expect(prisma.role.update).not.toHaveBeenCalled();
    });

    it("lets held permissions and keys the role already had through", async () => {
        const { svc, prisma } = setup({ key: "custom_x", permissions: [PERMISSIONS.BILLING_MANAGE] });
        await svc.update("w1", "r1", { permissions: [PERMISSIONS.BILLING_MANAGE, PERMISSIONS.CONTENT_READ] } as never, "admin", actor);
        expect(prisma.role.update).toHaveBeenCalled();
        await svc.create("w1", { name: "Y", permissions: [PERMISSIONS.CONTENT_READ] } as never, "admin", actor);
        expect(prisma.role.create).toHaveBeenCalled();
    });

    it("duplicate role name is a 409", async () => {
        const { svc } = setup();
        clash = { id: "other" };
        await expect(svc.create("w1", { name: "X", permissions: [PERMISSIONS.CONTENT_READ] } as never, "super_admin")).rejects.toThrow(ConflictException);
    });

    it("unknown dashboard is a 400", async () => {
        const { svc } = setup();
        await expect(svc.create("w1", { name: "X", permissions: [PERMISSIONS.CONTENT_READ], dashboard: "nope" } as never, "super_admin")).rejects.toThrow(/Unknown dashboard/);
    });

    it("patching super_admin permissions is a 400", async () => {
        const { svc, prisma } = setup({ key: "super_admin", permissions: ["*"] });
        await expect(svc.update("w1", "r1", { permissions: ["*"] } as never, "super_admin")).rejects.toThrow(BadRequestException);
        expect(prisma.role.update).not.toHaveBeenCalled();
    });
});

describe("role edits are pinned", () => {
    it("update() sets customizedAt", async () => {
        const { svc, prisma } = setup();
        await svc.update("w1", "r1", { name: "Y" } as never, "super_admin");
        const arg = (prisma.role.update.mock.calls[0] as unknown as [{ data: { customizedAt?: unknown } }])[0];
        expect(arg.data.customizedAt).toBeInstanceOf(Date);
    });

    it("reset() restores defaults and clears customizedAt and pendingDefaults", async () => {
        const prisma = {
            role: {
                findFirst: vi.fn(async () => ({ id: "r1", key: "editor", isSystem: true })),
                update: vi.fn(async () => ({})),
            },
        };
        const svc = new RolesService(prisma as never);
        await svc.reset("w1", "r1", "super_admin");
        const arg = (prisma.role.update.mock.calls[0] as unknown as [{ data: Record<string, unknown> }])[0];
        expect(arg.data.name).toBe("Editor");
        expect(arg.data.customizedAt).toBeNull();
        expect(arg.data.pendingDefaults).toEqual([]);
        expect(Array.isArray(arg.data.permissions)).toBe(true);
    });

    it("reset() refuses a custom role", async () => {
        const prisma = { role: { findFirst: vi.fn(async () => ({ id: "r1", key: "custom_x", isSystem: false })), update: vi.fn() } };
        await expect(new RolesService(prisma as never).reset("w1", "r1", "super_admin")).rejects.toThrow(/system roles/);
    });
});

describe("reset and add respect what the actor holds", () => {
    const mk = (permissions: string[], pendingDefaults: string[] = []) => {
        const prisma = { role: { findFirst: vi.fn(async () => ({ id: "r1", key: "editor", isSystem: true, permissions, pendingDefaults })), update: vi.fn(async () => ({})) } };
        return { svc: new RolesService(prisma as never), prisma };
    };
    it("reset() cannot hand out permissions the actor lacks", async () => {
        const { svc, prisma } = mk([PERMISSIONS.CONTENT_READ]);
        await expect(svc.reset("w1", "r1", "admin", [PERMISSIONS.CONTENT_READ])).rejects.toThrow(/can't grant/);
        expect(prisma.role.update).not.toHaveBeenCalled();
    });
    it("Add cannot hand out a pending permission the actor lacks", async () => {
        const { svc, prisma } = mk([PERMISSIONS.CONTENT_READ], [PERMISSIONS.SEO_MANAGE]);
        await expect(svc.resolvePending("w1", "r1", "add", "admin", [PERMISSIONS.CONTENT_READ])).rejects.toThrow(/can't grant/);
        expect(prisma.role.update).not.toHaveBeenCalled();
        await svc.resolvePending("w1", "r1", "add", "super_admin", ["*"]);
        expect(prisma.role.update).toHaveBeenCalled();
    });
});

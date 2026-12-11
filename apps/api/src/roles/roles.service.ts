import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { PERMISSIONS, SYSTEM_ROLES } from "@flowcms/shared";
import { PrismaService } from "../prisma/prisma.service";
import { CreateRoleDto, UpdateRoleDto } from "./dto";

/** Human-readable groupings of the permission catalog for the role editor UI. */
const PERMISSION_CATALOG = [
    {
        group: "Workspace",
        items: [
            { key: PERMISSIONS.WORKSPACE_MANAGE, label: "Manage workspace settings" },
            { key: PERMISSIONS.USERS_MANAGE, label: "Manage users" },
            { key: PERMISSIONS.ROLES_MANAGE, label: "Manage roles" },
            { key: PERMISSIONS.INTEGRATIONS_MANAGE, label: "Manage integrations" },
            { key: PERMISSIONS.APITOKENS_MANAGE, label: "Manage API tokens" },
            { key: PERMISSIONS.WEBHOOKS_MANAGE, label: "Manage webhooks" },
            { key: PERMISSIONS.BILLING_MANAGE, label: "Manage billing" },
            { key: PERMISSIONS.SECURITY_MANAGE, label: "Manage security" },
        ],
    },
    {
        group: "Content",
        items: [
            { key: PERMISSIONS.CONTENT_READ, label: "View content" },
            { key: PERMISSIONS.CONTENT_CREATE, label: "Create content" },
            { key: PERMISSIONS.CONTENT_UPDATE, label: "Edit content" },
            { key: PERMISSIONS.CONTENT_PUBLISH, label: "Publish / approve content" },
            { key: PERMISSIONS.CONTENT_DELETE, label: "Delete content" },
            { key: PERMISSIONS.CONTENT_RESTORE, label: "Restore versions and deleted entries" },
            { key: PERMISSIONS.MEDIA_READ, label: "View media" },
            { key: PERMISSIONS.MEDIA_MANAGE, label: "Manage media" },
        ],
    },
    {
        group: "SEO & AI",
        items: [
            { key: PERMISSIONS.SEO_READ, label: "View SEO" },
            { key: PERMISSIONS.SEO_MANAGE, label: "Manage SEO" },
            { key: PERMISSIONS.ANALYTICS_READ, label: "View analytics" },
            { key: PERMISSIONS.AI_USE, label: "Use AI tools" },
            { key: PERMISSIONS.AI_MANAGE, label: "Configure AI" },
        ],
    },
    {
        group: "Collaboration",
        items: [{ key: PERMISSIONS.CHAT_USE, label: "Use chat" }],
    },
];

const KNOWN_PERMISSIONS = new Set<string>(Object.values(PERMISSIONS));

/** Only real permission keys are stored, and only a Super Admin may grant "*".
 *  Keys the role already holds pass through unchanged, so editing an older role
 *  doesn't fail on a key that has since left the catalog. */
/** True when the actor's permissions cover p: held outright, or "<area>.read" covered by "<area>.manage". */
export function holds(held: Set<string>, p: string) {
    return held.has("*") || held.has(p) || (p.endsWith(".read") && held.has(p.slice(0, -5) + ".manage"));
}

export function checkPermissions(perms: string[], actorRoleKey: string, existing: string[] = [], actorPerms: string[] = []): string[] {
    const had = new Set(existing);
    const unknown = perms.filter((p) => p !== "*" && !KNOWN_PERMISSIONS.has(p) && !had.has(p));
    if (unknown.length) throw new BadRequestException(`Unknown permission: ${unknown.join(", ")}.`);
    if (perms.includes("*") && !had.has("*") && actorRoleKey !== "super_admin") throw new ForbiddenException("Only a Super Admin can grant full access (*).");
    // Nobody can hand out a permission they do not hold themselves.
    if (actorRoleKey !== "super_admin" && !actorPerms.includes("*")) {
        const held = new Set(actorPerms);
        const over = perms.filter((p) => !holds(held, p) && !had.has(p));
        if (over.length) throw new ForbiddenException(`You can't grant permissions you don't have: ${over.join(", ")}.`);
    }
    return [...new Set(perms)];
}

const DASHBOARDS = ["overview", "seo", "editor", "research"];

@Injectable()
export class RolesService {
    constructor(private readonly prisma: PrismaService) {}

    catalog() {
        return { dashboards: DASHBOARDS, groups: PERMISSION_CATALOG };
    }

    async list(workspaceId: string) {
        const roles = await this.prisma.role.findMany({
            where: { workspaceId },
            include: { _count: { select: { memberships: true } } },
            orderBy: [{ isSystem: "desc" }, { name: "asc" }],
        });
        return roles.map((r) => ({
            id: r.id,
            key: r.key,
            name: r.name,
            description: r.description,
            permissions: r.permissions as string[],
            dashboard: r.dashboard,
            lockSeoMeta: r.lockSeoMeta,
            allowedTypeIds: (r.allowedTypeIds as string[]) ?? [],
            isSystem: r.isSystem,
            customized: r.customizedAt !== null,
            pendingDefaults: ((r.pendingDefaults as string[] | null) ?? []).filter((k) => !(r.permissions as string[]).includes(k)),
            memberCount: r._count.memberships,
        }));
    }

    private async uniqueKey(workspaceId: string, name: string) {
        const base =
            "custom_" +
            name
                .toLowerCase()
                .replace(/[^a-z0-9]+/g, "_")
                .replace(/^_+|_+$/g, "")
                .slice(0, 40);
        let key = base;
        let n = 1;
        while (
            await this.prisma.role.findUnique({ where: { workspaceId_key: { workspaceId, key } } })
        ) {
            key = `${base}_${n++}`;
        }
        return key;
    }

    private checkDashboard(d?: string) {
        if (d !== undefined && !DASHBOARDS.includes(d)) throw new BadRequestException(`Unknown dashboard: ${d}.`);
    }

    private async assertNameFree(workspaceId: string, name: string, exceptId?: string) {
        const clash = await this.prisma.role.findFirst({ where: { workspaceId, name: { equals: name, mode: "insensitive" }, ...(exceptId ? { id: { not: exceptId } } : {}) } });
        if (clash) throw new ConflictException("A role with that name already exists.");
    }

    async create(workspaceId: string, dto: CreateRoleDto, actorRoleKey: string, actorPerms: string[] = []) {
        const permissions = checkPermissions(dto.permissions, actorRoleKey, [], actorPerms);
        this.checkDashboard(dto.dashboard);
        await this.assertNameFree(workspaceId, dto.name);
        const key = await this.uniqueKey(workspaceId, dto.name);
        const role = await this.prisma.role.create({
            data: {
                workspaceId,
                key,
                name: dto.name,
                description: dto.description ?? null,
                permissions,
                dashboard: dto.dashboard ?? "editor",
                lockSeoMeta: dto.lockSeoMeta ?? false,
                allowedTypeIds: dto.allowedTypeIds ?? [],
                isSystem: false,
            },
        });
        return { id: role.id, key: role.key };
    }

    async update(workspaceId: string, roleId: string, dto: UpdateRoleDto, actorRoleKey: string, actorPerms: string[] = []) {
        const role = await this.prisma.role.findFirst({ where: { id: roleId, workspaceId } });
        if (!role) throw new NotFoundException("Role not found.");

        // The Super Admin role always keeps full power.
        if (role.key === "super_admin" && dto.permissions) throw new BadRequestException("The Super Admin role always has full access; its permissions can't be changed.");
        this.checkDashboard(dto.dashboard);
        if (dto.name !== undefined && dto.name !== role.name) await this.assertNameFree(workspaceId, dto.name, roleId);
        const permissions =
            role.key === "super_admin" ? ["*"] : dto.permissions ? checkPermissions(dto.permissions, actorRoleKey, role.permissions as string[], actorPerms) : (role.permissions as string[]);

        await this.prisma.role.update({
            where: { id: roleId },
            data: {
                name: dto.name ?? role.name,
                description: dto.description ?? role.description,
                permissions,
                dashboard: dto.dashboard ?? role.dashboard,
                lockSeoMeta: dto.lockSeoMeta ?? role.lockSeoMeta,
                allowedTypeIds: dto.allowedTypeIds ?? (role.allowedTypeIds as string[]),
                // Any edit pins the role: redeploys never change it again until someone resets it.
                customizedAt: new Date(),
            },
        });
        return { ok: true };
    }

    /** Put a system role back to the shipped defaults (name, description, dashboard, permissions). */
    async reset(workspaceId: string, roleId: string, actorRoleKey = "", actorPerms: string[] = []) {
        const role = await this.prisma.role.findFirst({ where: { id: roleId, workspaceId } });
        if (!role) throw new NotFoundException("Role not found.");
        const def = SYSTEM_ROLES.find((d) => d.key === role.key);
        if (!role.isSystem || !def) throw new BadRequestException("Only system roles can be reset to default.");
        // Same rule as an edit: nobody hands out a permission they do not hold themselves.
        checkPermissions(def.permissions, actorRoleKey, role.permissions as string[], actorPerms);
        await this.prisma.role.update({
            where: { id: roleId },
            data: {
                name: def.name,
                description: def.description,
                permissions: def.permissions,
                dashboard: def.dashboard,
                appliedDefaults: def.permissions,
                pendingDefaults: [],
                customizedAt: null,
            },
        });
        return { ok: true };
    }

    /** Resolve the "new permissions available" note: add them to the role, or dismiss. */
    async resolvePending(workspaceId: string, roleId: string, action: "add" | "dismiss", actorRoleKey = "", actorPerms: string[] = []) {
        const role = await this.prisma.role.findFirst({ where: { id: roleId, workspaceId } });
        if (!role) throw new NotFoundException("Role not found.");
        const pending = ((role.pendingDefaults as string[] | null) ?? []).filter((k) => KNOWN_PERMISSIONS.has(k));
        const data: { pendingDefaults: string[]; permissions?: string[] } = { pendingDefaults: [] };
        if (action === "add") data.permissions = checkPermissions([...(role.permissions as string[]), ...pending], actorRoleKey, role.permissions as string[], actorPerms);
        await this.prisma.role.update({ where: { id: roleId }, data });
        return { ok: true };
    }

    async remove(workspaceId: string, roleId: string) {
        const role = await this.prisma.role.findFirst({
            where: { id: roleId, workspaceId },
            include: { _count: { select: { memberships: true } } },
        });
        if (!role) throw new NotFoundException("Role not found.");
        if (role.isSystem) throw new BadRequestException("System roles can't be deleted.");
        if (role._count.memberships > 0) {
            throw new BadRequestException(
                "Reassign the people using this role before deleting it.",
            );
        }
        await this.prisma.role.delete({ where: { id: roleId } });
        return { ok: true };
    }
}

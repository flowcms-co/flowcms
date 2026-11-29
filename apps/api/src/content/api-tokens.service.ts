import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { ApiToken, ApiTokenType } from "@flowcms/db";
import { can, generateToken, PERMISSIONS } from "@flowcms/shared";
import { PrismaService } from "../prisma/prisma.service";
import { agentName } from "../common/actor";
import { NotificationsService } from "../notifications/notifications.service";

export class CreateApiTokenInput {
    name!: string;
    type?: ApiTokenType;
    expiresAt?: string;
    /** Permission keys this token may exercise (e.g. "content.publish"). Empty =
     *  unrestricted (back-compat: tokens predating scoping have no scopes). */
    scopes?: string[];
}

/** Parse a requested expiry. A token that is unreadable as a date, or already
 *  expired, would be dead on arrival, so both are refused up front. */
export function parseExpiry(expiresAt: string | undefined, now = new Date()): Date | null {
    if (!expiresAt) return null;
    const at = new Date(expiresAt);
    if (Number.isNaN(at.getTime())) throw new BadRequestException("The expiry date isn’t a valid date.");
    if (at <= now) throw new BadRequestException("The expiry date must be in the future.");
    return at;
}

@Injectable()
export class ApiTokensService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly notifications: NotificationsService,
    ) {}

    /** Tell the workspace's token managers (not the person who did it) in the app only, never by email.
     *  Best-effort: a failure here must not fail the token change. */
    private async notifyAdmins(workspaceId: string, actorId: string | undefined, title: string, body: (who: string) => string) {
        try {
            const members = await this.prisma.membership.findMany({
                where: { workspaceId },
                include: { role: { select: { permissions: true } } },
            });
            const ids = members.filter((m) => m.userId !== actorId && can(m.role.permissions as string[], PERMISSIONS.APITOKENS_MANAGE)).map((m) => m.userId);
            if (ids.length === 0) return;
            const actor = actorId ? await this.prisma.user.findUnique({ where: { id: actorId }, select: { name: true, email: true } }) : null;
            const who = actor?.name || actor?.email || "Someone";
            await this.notifications.createMany(workspaceId, ids, { type: "apitoken", title, body: body(who), href: "/settings/api-keys" }, { email: false });
        } catch {
            /* notifications are best-effort */
        }
    }

    private sanitize(t: ApiToken) {
        return {
            id: t.id,
            name: t.name,
            prefix: t.prefix,
            type: t.type,
            // How a write token's changes are named wherever they are shown.
            historyName: t.type === "AGENT" || t.type === "ADMIN" ? agentName(t.name) : null,
            scopes: (t.scopes as string[]) ?? [],
            lastUsedAt: t.lastUsedAt,
            expiresAt: t.expiresAt,
            createdAt: t.createdAt,
        };
    }

    async list(workspaceId: string) {
        const rows = await this.prisma.apiToken.findMany({
            where: { workspaceId, revokedAt: null },
            orderBy: { createdAt: "desc" },
        });
        return rows.map((t) => this.sanitize(t));
    }

    /** Create a token and return the raw value ONCE (only the hash is stored). */
    async create(workspaceId: string, userId: string, input: CreateApiTokenInput) {
        // AGENT tokens can write content, so the empty-scopes back-compat rule
        // (empty = unrestricted) is dangerous as a silent default: a token meant to
        // be read-only would grant full write access. Require explicit scopes for new
        // AGENT tokens; pass ["*"] to intentionally grant everything (F-18).
        if (input.type === "AGENT" && (!input.scopes || input.scopes.length === 0)) {
            throw new BadRequestException('AGENT tokens require explicit scopes. Pass ["*"] for full access, or specific permission keys (e.g. "content.read").');
        }
        const expiresAt = parseExpiry(input.expiresAt);
        const { token, hash, prefix } = generateToken("flw");
        const created = await this.prisma.apiToken.create({
            data: {
                workspaceId,
                name: input.name,
                tokenHash: hash,
                prefix,
                type: input.type ?? "CONTENT",
                scopes: input.scopes ?? [],
                expiresAt,
                createdById: userId,
            },
        });
        const n = input.scopes?.length ?? 0;
        await this.notifyAdmins(workspaceId, userId, `API token created: ${created.name}`, (who) => `${who} created it with ${n} scope${n === 1 ? "" : "s"}.`);
        return { token, ...this.sanitize(created) };
    }

    /** Change a write token's scopes. An Agent token keeps at least one. */
    async updateScopes(workspaceId: string, id: string, scopes: string[], actorId?: string) {
        const existing = await this.prisma.apiToken.findFirst({ where: { id, workspaceId, revokedAt: null } });
        if (!existing) throw new NotFoundException("Token not found.");
        if (existing.type !== "AGENT" && existing.type !== "ADMIN") throw new BadRequestException("Only Agent and Admin tokens have scopes.");
        if (existing.type === "AGENT" && scopes.length === 0) throw new BadRequestException("An Agent token needs at least one scope.");
        const updated = await this.prisma.apiToken.update({ where: { id }, data: { scopes } });
        await this.notifyAdmins(workspaceId, actorId, `API token scopes changed: ${updated.name}`, (who) => `${who} changed it to ${scopes.length} scope${scopes.length === 1 ? "" : "s"}.`);
        return { before: (existing.scopes as string[]) ?? [], after: this.sanitize(updated) };
    }

    async revoke(workspaceId: string, id: string, actorId?: string) {
        // Soft-delete: stamp revokedAt (no hard delete). Auth guards reject revoked
        // tokens and list() hides them, but the row + its audit trail are preserved.
        const existing = await this.prisma.apiToken.findFirst({ where: { id, workspaceId, revokedAt: null } });
        if (!existing) throw new NotFoundException("Token not found.");
        await this.prisma.apiToken.update({ where: { id }, data: { revokedAt: new Date() } });
        await this.notifyAdmins(workspaceId, actorId, `API token revoked: ${existing.name}`, (who) => `${who} revoked it.`);
        return { ok: true };
    }
}

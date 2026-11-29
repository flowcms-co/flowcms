import { describe, expect, it, vi } from "vitest";
import { ApiTokensService, parseExpiry } from "./api-tokens.service";
import { NotificationsService } from "../notifications/notifications.service";

describe("parseExpiry", () => {
    const now = new Date("2026-01-10T00:00:00Z");
    it("treats no expiry as never expiring", () => {
        expect(parseExpiry(undefined, now)).toBeNull();
        expect(parseExpiry("", now)).toBeNull();
    });
    it("accepts a future date", () => {
        expect(parseExpiry("2026-02-01T00:00:00Z", now)?.toISOString()).toBe("2026-02-01T00:00:00.000Z");
    });
    it("refuses a past date, the current moment, and an unreadable date", () => {
        expect(() => parseExpiry("2026-01-09T00:00:00Z", now)).toThrow(/future/);
        expect(() => parseExpiry(now.toISOString(), now)).toThrow(/future/);
        expect(() => parseExpiry("next tuesday-ish", now)).toThrow(/valid date/);
    });
});

describe("history name", () => {
    it("is given for the tokens that can write", async () => {
        const rows = ["AGENT", "ADMIN", "CONTENT"].map((type) => ({ name: "City pages script", type }));
        const list = await new ApiTokensService({ apiToken: { findMany: async () => rows } } as never, {} as never).list("w");
        expect(list.map((t) => t.historyName)).toEqual(["Flow Agent · City pages script", "Flow Agent · City pages script", null]);
    });
});

describe("token change notifications", () => {
    const row = { id: "t1", name: "Bot", type: "AGENT", scopes: ["*"], prefix: "p", tokenHash: "h", workspaceId: "w" };
    function setup() {
        const members = [
            { userId: "actor", role: { permissions: ["apitokens.manage"] } },
            { userId: "admin", role: { permissions: ["apitokens.manage"] } },
            { userId: "owner", role: { permissions: ["*"] } },
            { userId: "editor", role: { permissions: ["content.read"] } },
        ];
        const prisma = {
            apiToken: { create: async () => row, findFirst: async () => row, update: async () => row },
            membership: { findMany: async () => members },
            user: { findUnique: async () => ({ name: "Ann", email: "a@x.io" }) },
        };
        const mail = { sendTemplate: vi.fn() };
        const realtime = { emitToUser: vi.fn() };
        const created = { createMany: vi.fn(), create: vi.fn() };
        const notifications = new NotificationsService(
            { notification: { createMany: created.createMany, count: async () => 0 }, user: prisma.user, workspace: {} } as never,
            mail as never,
            realtime as never,
        );
        const svc = new ApiTokensService(prisma as never, notifications);
        return { svc, mail, created };
    }
    const flush = () => new Promise((r) => setTimeout(r, 0));
    async function check(act: (s: ApiTokensService) => Promise<unknown>, title: string, body: string) {
        const { svc, mail, created } = setup();
        await act(svc);
        await flush();
        const arg = created.createMany.mock.calls[0][0] as { data: { userId: string; title: string; body: string; href: string }[] };
        expect(arg.data.map((d) => d.userId).sort()).toEqual(["admin", "owner"]);
        expect(arg.data[0]).toMatchObject({ title, body, href: "/settings/api-keys" });
        expect(mail.sendTemplate).not.toHaveBeenCalled();
    }
    it("tells admins, not the actor, when a token is created", () =>
        check((s) => s.create("w", "actor", { name: "Bot", type: "AGENT", scopes: ["*", "content.read"] }), "API token created: Bot", "Ann created it with 2 scopes."));
    it("tells admins, not the actor, when scopes change", () =>
        check((s) => s.updateScopes("w", "t1", ["*"], "actor"), "API token scopes changed: Bot", "Ann changed it to 1 scope."));
    it("tells admins, not the actor, when a token is revoked", () =>
        check((s) => s.revoke("w", "t1", "actor"), "API token revoked: Bot", "Ann revoked it."));
    it("does not fail the token write when notifying fails", async () => {
        const { svc } = setup();
        (svc as unknown as { prisma: { membership: { findMany: () => Promise<never> } } }).prisma.membership.findMany = async () => {
            throw new Error("db down");
        };
        await expect(svc.revoke("w", "t1", "actor")).resolves.toEqual({ ok: true });
    });
});

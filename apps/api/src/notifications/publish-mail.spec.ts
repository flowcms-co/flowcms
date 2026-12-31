import { describe, expect, it, vi } from "vitest";
import { NotificationsService } from "./notifications.service";
import { PublishMailService } from "./publish-mail.service";
import { maybeAccepted } from "../mail/mail.service";

const NOW = new Date("2027-01-01T12:00:00Z");
const ago = (min: number) => new Date(+NOW - min * 60_000);

describe("email toggles", () => {
    const setup = (notificationPrefs: Record<string, boolean>, role = { permissions: ["content.read"], allowedTypeIds: [] as string[] }, typeIds: string[] | null = null) => {
        const send = vi.fn(async () => ({ sent: true }));
        const create = vi.fn(async () => ({}));
        const prisma = {
            notification: { create, count: vi.fn(async () => 1) },
            user: { findUnique: vi.fn(async () => ({ email: "a@example.com", name: "A", notificationPrefs })) },
            workspace: { findUnique: vi.fn(async () => ({ name: "W" })) },
            membership: { findFirst: vi.fn(async () => ({ role })) },
            contentEntry: { findFirst: vi.fn(async () => ({ contentTypeId: "ct-page" })) },
        };
        const service = new NotificationsService(prisma as never, { sendTemplate: send } as never, { emitToUser: vi.fn() } as never, { allowedTypeIds: async () => typeIds } as never);
        const notify = async (type: string, alwaysEmail?: boolean) => {
            await service.create("w", "u", { type, title: "t", href: "/content/editor?id=e1" }, { alwaysEmail });
            await new Promise((r) => setTimeout(r, 0));
        };
        return { notify, send, create };
    };

    it.each([
        ["review_requested", "n1"],
        ["approved", "n1"],
        ["changes_requested", "n1"],
        ["scheduled", "n1"],
        ["published", "n2"],
        ["mention", "n3"],
        ["job", "n8"],
    ])("%s: %s off keeps the bell row and sends nothing", async (type, key) => {
        const t = setup({ [key]: false });
        await t.notify(type);
        expect(t.create).toHaveBeenCalledOnce();
        expect(t.send).not.toHaveBeenCalled();
    });

    it("emails a user who never saved any toggle", async () => {
        const t = setup({});
        await t.notify("review_requested");
        await t.notify("published");
        expect(t.send).toHaveBeenCalledTimes(2);
    });

    it("drops the single published email when the publish summary is on", async () => {
        const t = setup({ n7: true });
        await t.notify("published");
        expect(t.send).not.toHaveBeenCalled();
    });

    it("keeps the single email for someone the summary leaves out", async () => {
        const blind = setup({ n7: true }, { permissions: [], allowedTypeIds: [] });
        await blind.notify("published");
        expect(blind.send).toHaveBeenCalledOnce();
        const limited = setup({ n7: true }, undefined, ["ct-article"]);
        await limited.notify("published");
        expect(limited.send).toHaveBeenCalledOnce();
    });

    it("ignores the old background task switch, and always emails a failure", async () => {
        const old = setup({ n5: false });
        await old.notify("job");
        expect(old.send).toHaveBeenCalledOnce();
        const off = setup({ n8: false });
        await off.notify("job", true);
        expect(off.send).toHaveBeenCalledOnce();
    });
});

describe("publish summary email", () => {
    type Row = { resourceId: string; title: string; entryType: string; createdAt: Date; action: string; mode?: string };
    const row = (id: string, min: number, extra: Partial<Row> = {}): Row => ({ resourceId: id, title: `Page ${id}`, entryType: "page", createdAt: ago(min), action: "content.publish", ...extra });
    type Result = { sent: boolean; reason?: string; maybeAccepted?: boolean };
    type Where = { createdAt: { gt: Date; lte: Date }; entryType?: { in: string[] } };

    const setup = (rows: Row[], opts: { at?: Date | null; prefs?: Record<string, boolean>; results?: Result[]; users?: number; permissions?: string[]; typeIds?: string[] } = {}) => {
        const members = Array.from({ length: opts.users ?? 1 }, (_, i) => ({ id: `m${i}`, workspaceId: "w", publishMailAt: opts.at === undefined ? ago(120) : opts.at }));
        const user = (i: number) => ({ email: `${i}@example.com`, name: "A", notificationPrefs: opts.prefs ?? { n7: true } });
        const match = (w: Where) =>
            rows
                .filter((r) => r.createdAt > w.createdAt.gt && r.createdAt <= w.createdAt.lte && (!w.entryType || w.entryType.in.includes(r.entryType)))
                .filter((r) => r.action === "content.publish" || (r.action === "content.restore" && r.mode === "publish"))
                .sort((a, b) => +b.createdAt - +a.createdAt);
        const unique = (list: Row[]) => [...new Map(list.map((r) => [r.resourceId, r])).values()];
        const prisma = {
            membership: {
                findMany: vi.fn(async ({ where }: { where: { user?: unknown } }) => {
                    const all = members.map((m, i) => ({ ...m, user: user(i), role: { permissions: opts.permissions ?? ["content.read"], allowedTypeIds: [] } }));
                    if (where.user) return user(0).notificationPrefs.n7 === true ? all : [];
                    return all.filter((m) => m.publishMailAt);
                }),
                updateMany: vi.fn(async ({ where, data }: { where: { id: string | { in: string[] }; publishMailAt?: Date | null }; data: { publishMailAt: Date | null } }) => {
                    const hit = members.filter(
                        (m) =>
                            (typeof where.id === "string" ? m.id === where.id : where.id.in.includes(m.id)) &&
                            (where.publishMailAt === undefined || m.publishMailAt?.getTime() === where.publishMailAt?.getTime()),
                    );
                    for (const m of hit) m.publishMailAt = data.publishMailAt;
                    return { count: hit.length };
                }),
            },
            auditLog: {
                findFirst: vi.fn(async ({ where, orderBy }: { where: Where; orderBy: { createdAt: "asc" | "desc" } }) => {
                    const l = match(where);
                    return (orderBy.createdAt === "asc" ? l.at(-1) : l[0]) ?? null;
                }),
                groupBy: vi.fn(async ({ where }: { where: Where }) => unique(match(where))),
                findMany: vi.fn(async ({ where, take }: { where: Where; take: number }) => unique(match(where)).slice(0, take)),
            },
            contentType: { findMany: vi.fn(async () => [{ id: "ct-page", apiId: "page", name: "City page" }]) },
        };
        const results = [...(opts.results ?? [])];
        const send = vi.fn<(w: string, key: string, to: string, vars: Record<string, string>) => Promise<Result>>(async () => results.shift() ?? { sent: true });
        const make = () => new PublishMailService(prisma as never, { sendTemplate: send } as never, { tryAcquire: async () => true } as never, { allowedTypeIds: async () => opts.typeIds ?? null } as never);
        const service = make();
        const later = (min: number) => new Date(+NOW + min * 60_000);
        return { run: (min = 0) => service.run(later(min)), copy: () => make().run(NOW), send, members };
    };

    it("groups thousands of publishes into one capped email", async () => {
        const t = setup(Array.from({ length: 3000 }, (_, i) => row(String(i), 10)));
        expect(await t.run()).toBe(1);
        expect(await t.run()).toBe(0);
        expect(t.send).toHaveBeenCalledOnce();
        const vars = t.send.mock.calls[0][3];
        expect(vars.count).toBe("3000");
        expect(vars.items.split("<br>")).toHaveLength(20);
        expect(vars.more).toBe("And 2980 more.");
    });

    it("includes restore-and-publish, escapes titles and names the type", async () => {
        const t = setup([row("a", 10, { title: "<b>x</b>" }), row("b", 9, { action: "content.restore", mode: "publish" }), row("c", 8, { action: "content.restore", mode: "draft" })]);
        await t.run();
        const vars = t.send.mock.calls[0][3];
        expect(vars.count).toBe("2");
        expect(vars.items).toContain("&lt;b&gt;x&lt;/b&gt;</a> (City page)");
        expect(vars.items).toContain("/content/editor?id=a");
    });

    it("tells a role only about what it may see", async () => {
        const blind = setup([row("a", 10)], { permissions: [] });
        expect(await blind.run()).toBe(0);
        const limited = setup([row("a", 10), row("b", 10, { entryType: "secret" })], { typeIds: ["ct-page"] });
        await limited.run();
        expect(limited.send.mock.calls[0][3].count).toBe("1");
    });

    it("waits for a quiet spell, but not for ever", async () => {
        const busy = setup([row("a", 2)]);
        expect(await busy.run()).toBe(0);
        expect(await busy.run(4)).toBe(1);
        const long = setup([row("a", 31), row("b", 1)]);
        expect(await long.run()).toBe(1);
    });

    it("sends once when two copies run together", async () => {
        const t = setup([row("a", 10)]);
        await Promise.all([t.run(), t.copy()]);
        expect(t.send).toHaveBeenCalledOnce();
    });

    it("keeps a publish made just before the first check of a new switch-on", async () => {
        const t = setup([row("a", 0.5), row("old", 10)], { at: null });
        expect(await t.run()).toBe(0);
        expect(await t.run(6)).toBe(1);
        expect(t.send.mock.calls[0][3].count).toBe("1");
    });

    it("forgets the position when switched off", async () => {
        const t = setup([row("a", 10)], { prefs: {} });
        expect(await t.run()).toBe(0);
        expect(t.members[0].publishMailAt).toBeNull();
    });

    it("waits longer after each provider failure, leaving the rest of the workspace alone", async () => {
        const down = { sent: false };
        const t = setup([row("a", 10)], { users: 3, results: [down, down, down] });
        await t.run();
        expect(t.send).toHaveBeenCalledOnce();
        await t.run(0.5);
        expect(t.send).toHaveBeenCalledOnce();
        await t.run(1);
        expect(t.send).toHaveBeenCalledTimes(2);
        await t.run(2);
        expect(t.send).toHaveBeenCalledTimes(2);
        await t.run(3);
        expect(t.send).toHaveBeenCalledTimes(3);
        // The provider is back: everyone gets theirs, each once.
        expect(await t.run(60)).toBe(3);
        expect(await t.run(61)).toBe(0);
    });

    it("does not send again what the server may have accepted", async () => {
        const t = setup([row("a", 10)], { results: [{ sent: false, maybeAccepted: true }] });
        await t.run();
        await t.run(5);
        expect(t.send).toHaveBeenCalledOnce();
    });

    it("moves on when no provider is set up", async () => {
        const t = setup([row("a", 10)], { results: [{ sent: false, reason: "email-not-configured" }] });
        await t.run();
        await t.run(5);
        expect(t.send).toHaveBeenCalledOnce();
    });

    it("tells a dropped connection from a refusal", () => {
        expect(maybeAccepted({ code: "ETIMEDOUT", message: "Timeout", timeoutType: "SOCKET_TIMEOUT" })).toBe(true);
        expect(maybeAccepted({ code: "ECONNECTION", message: "Connection closed unexpectedly" })).toBe(true);
        for (const timeoutType of ["CONNECT_TIMEOUT", "GREETING_TIMEOUT", "UPGRADE_TIMEOUT"]) expect(maybeAccepted({ code: "ETIMEDOUT", timeoutType })).toBe(false);
        expect(maybeAccepted({ code: "EMESSAGE", responseCode: 451 })).toBe(false);
        expect(maybeAccepted({ message: "fetch failed", cause: { code: "ECONNREFUSED" } })).toBe(false);
    });
});

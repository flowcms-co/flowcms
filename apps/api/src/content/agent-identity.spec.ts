import { describe, expect, it, vi } from "vitest";
import { AuditService } from "../audit/audit.service";
import { AuditExportController } from "../ee/audit-export/audit-export.controller";
import { buildActivity } from "../dashboard/dashboard-math";
import { ContentEntriesService } from "./content-entries.service";
import { requestContext } from "../common/request-context";
import { ContentListService } from "./content-list.service";
import { TrashController } from "./trash.controller";

/** Every reader shows a token's change as the agent, without a database. */
const STORED = "City pages script (API token)";
const SHOWN = "Flow Agent · City pages script";
const creator = { id: "u1", name: "Harsh", email: "h@x.test" };
const at = new Date("2026-11-01T10:00:00Z");

/** A review made through a token: the creator's user id, the token's name and id. */
const tokenReview = {
    id: "a1", workspaceId: "w", action: "content.publish", resource: "ContentEntry", resourceId: "e1", entryType: "page", title: "T", slug: "t",
    versionBefore: 1, versionAfter: 2, metadata: { deletedBy: STORED }, ip: null, userAgent: null, createdAt: at,
    userId: "u1", user: creator, actorName: STORED, actorRole: "API token", tokenId: "t1",
};

function auditService() {
    const dispatch = vi.fn(async (..._a: unknown[]) => undefined);
    const send = vi.fn(async (..._a: unknown[]) => ({}));
    const prisma = {
        auditLog: { findMany: async () => [tokenReview], count: async () => 1, create: async ({ data }: { data: { action: string } }) => ({ ...tokenReview, action: data.action }) },
        workspace: { findUnique: async () => ({ alertsEnabled: true, alertEmails: ["a@x.test"], name: "W" }) },
        membership: { findMany: async () => [], findFirst: async () => null },
        apiToken: { findMany: async () => [{ id: "t1", name: "City pages script", revokedAt: at }] },
    };
    return { audit: new AuditService(prisma as never, {} as never, { dispatch } as never, { send } as never), dispatch, send };
}

describe("agent identity in what the API returns", () => {
    it("activity log: the agent, not the token's creator", async () => {
        const { audit } = auditService();
        const { items } = await audit.list("w");
        expect(items[0]).toMatchObject({ tokenId: "t1", actor: { kind: "agent", id: "t1", name: SHOWN, email: null, role: "Agent" }, metadata: { deletedBy: SHOWN } });
        expect(await audit.actors("w")).toEqual([{ id: "t1", name: `${SHOWN}, revoked`, kind: "agent" }]);
    });

    it("person filter: a token's rows stay out, even with the creator's id on them", async () => {
        const findMany = vi.fn(async (..._a: unknown[]) => []);
        const audit = new AuditService({ auditLog: { findMany, count: async () => 0 } } as never, {} as never, {} as never, {} as never);
        await audit.list("w", { user: "u1" });
        expect(findMany.mock.calls[0][0]).toMatchObject({ where: { AND: [{ OR: [{ userId: "u1", tokenId: null }, { tokenId: "u1" }] }] } });
    });

    it("a row of a removed user stays a person's, not a guess at a token", async () => {
        const orphan = { ...tokenReview, user: null, actorName: null, tokenId: null, metadata: null };
        const audit = new AuditService({ auditLog: { findMany: async () => [orphan], count: async () => 1 }, apiToken: { findMany: async () => [] } } as never, {} as never, {} as never, {} as never);
        expect((await audit.list("w")).items[0].actor).toMatchObject({ kind: "user", id: "u1", name: "Former member", email: null });
    });

    it("alert webhook and email", async () => {
        const { audit, dispatch } = auditService();
        await audit.log({ workspaceId: "w", action: "content.publish", resource: "ContentEntry" });
        expect(dispatch.mock.calls[0][2]).toMatchObject({ actor: SHOWN, actorKind: "agent", tokenId: "t1", metadata: { deletedBy: SHOWN } });
    });

    it("no publish mail for a token; a delete is still mailed", async () => {
        const publish = auditService();
        await publish.audit.log({ workspaceId: "w", action: "content.publish", resource: "ContentEntry" });
        expect(publish.send).not.toHaveBeenCalled();
        const del = auditService();
        await del.audit.log({ workspaceId: "w", action: "content.delete", resource: "ContentEntry" });
        expect((del.send.mock.calls[0][1] as { html: string }).html).toContain(`By ${SHOWN} at`);
    });

    it("CSV export: the new columns come last", async () => {
        const out: string[] = [];
        const res = { setHeader: () => undefined, write: (s: string) => out.push(s), end: () => undefined };
        await new AuditExportController(auditService().audit, { workspace: { findUnique: async () => ({ timezone: "UTC" }) } } as never).export({ workspaceId: "w" } as never, { max: "1" }, res as never);
        expect(out[0].trim().endsWith("metadata,actorKind,tokenId")).toBe(true);
        expect(out[1]).toContain(`,${SHOWN},Agent,`);
        expect(out[1].trim().endsWith(",agent,t1")).toBe(true);
    });

    it("version history and sign-off log", async () => {
        const prisma = {
            contentEntry: { findFirst: async () => ({ id: "e1", status: "DRAFT" }) },
            contentVersion: { findMany: async () => [{ id: "v1", versionNumber: 1, data: {}, actorName: STORED, createdById: "u1", createdAt: at, updatedAt: at }] },
            contentReview: { findMany: async () => [] },
            user: { findMany: async () => [] },
            workspace: { findUnique: async () => ({ approvalsRequired: 1 }) },
            auditLog: { findMany: async () => [tokenReview] },
        };
        const entries = new ContentEntriesService(prisma as never, {} as never, {} as never, {} as never, {} as never, {} as never, {} as never);
        expect((await entries.versions("w", "e1"))[0]).toMatchObject({ author: SHOWN, authorKind: "agent" });
        expect((await entries.listReviews("w", "e1")).history[0]).toMatchObject({ actor: SHOWN, actorKind: "agent", tokenId: "t1" });
    });

    it("content list: an entry with no person as author is the agent's", async () => {
        const rows: [RegExp, unknown[]][] = [[/FROM "ContentType"/, [{ id: "t1" }]], [/GROUP BY/, [{ typeId: "t1", status: "DRAFT", n: 1n }]], [/LATERAL/, [{ id: "e1" }]], [/"typeName"/, [{ id: "e1", authorId: null }]]];
        const prisma = { workspace: { findUnique: async () => ({ authorMode: "creator" }) }, $queryRaw: async (sql: TemplateStringsArray) => rows.find(([re]) => re.test(sql.join("?")))?.[1] ?? [] };
        const page = await new ContentListService(prisma as never).page("w", {});
        expect(page.items[0].author).toMatchObject({ id: null, kind: "agent", name: "Flow Agent" });
        expect(page.total).toBe(1);
    });

    it("dashboard: no person's id or picture on a token's change", () => {
        const rows = buildActivity(
            [{ id: "a1", action: "content.approve", userId: "u1", tokenId: "t1", actorName: STORED, resourceId: "e1", createdAt: at }],
            new Map([["e1", { title: "T", contentTypeId: "c" }]]),
            new Map([["u1", { name: "Harsh", role: "super_admin", roleName: "Super Admin", avatarUrl: "/h.png", avatarStyle: "1" }]]),
            () => "Page",
        );
        expect(rows[0]).toMatchObject({ kind: "agent", person: SHOWN, role: "system", roleName: "Agent", authorId: null, avatarUrl: null, avatarStyle: null });
    });

    it("deleted items", async () => {
        const prisma = { deletedItem: { findMany: async () => [{ id: "d1", deletedBy: STORED, deletedById: null }], count: async () => 1 } };
        const res = await new TrashController(prisma as never, {} as never, {} as never).list({ workspaceId: "w" } as never);
        expect(res.items[0]).toEqual({ id: "d1", deletedBy: SHOWN, deletedByKind: "agent" });
    });
});

describe("notifications for a token's status changes", () => {
    const token = { apiToken: { id: "t1", name: "City pages script" }, headers: {} };
    const session = { user: creator, headers: {} };

    function service(from: string) {
        const create = vi.fn(async (..._a: unknown[]) => undefined);
        const createMany = vi.fn(async (..._a: unknown[]) => undefined);
        const reviewers = vi.fn(async (..._a: unknown[]) => ["u1", "u2"]);
        const row = { id: "e1", status: from, data: { title: "City page" }, draftData: null, slug: "c", locale: "en", authorId: "u1", lastEditorId: null, authorOverrideId: null, contentType: { id: "c", name: "Page", apiId: "page", pluralApiId: "pages", schema: { fields: [] } } };
        let status = from;
        const prisma = {
            contentEntry: { findFirst: async () => row, update: async (a: { data: { status?: string } }) => ({ ...row, status: (status = a.data.status ?? status) }) },
            contentType: { findMany: async () => [] },
            contentVersion: { findFirst: async () => null, create: async () => ({}) },
            contentReview: { deleteMany: async () => ({}), upsert: async () => ({}), count: async () => 1, findMany: async () => [] },
            user: { findUnique: async () => creator, findMany: async () => [creator] },
            workspace: { findUnique: async () => ({ authorMode: "creator", approvalsRequired: 1 }) },
            auditLog: { findMany: async () => [] },
            $transaction: async (fn: (tx: unknown) => unknown) => fn({ $executeRaw: async () => 0 }),
        };
        const noop = { delByPrefix: async () => undefined, dispatch: async () => undefined, syncEntry: async () => undefined };
        const entries = new ContentEntriesService(prisma as never, noop as never, { create, createMany, reviewers } as never, noop as never, noop as never, {} as never, noop as never);
        return { entries, create, createMany, reviewers };
    }
    const run = <T>(req: object, fn: () => Promise<T>) => requestContext.run(req as never, fn);

    it("submit for review: every reviewer, named as the agent", async () => {
        const s = service("DRAFT");
        await run(token, () => s.entries.update("w", "e1", { status: "IN_REVIEW" } as never));
        expect(s.reviewers).toHaveBeenCalledWith("w", undefined);
        expect(s.createMany.mock.calls[0][2]).toMatchObject({ body: `${SHOWN} submitted “City page” for review.` });
    });

    it("publish: the author hears about it, even when they made the token", async () => {
        const s = service("APPROVED");
        await run(token, () => s.entries.publish("w", "e1", undefined, ["content.publish"]));
        expect(s.create.mock.calls[0].slice(1)).toMatchObject(["u1", { type: "published" }]);
    });

    it("approval through a token: names the agent, not the creator", async () => {
        const s = service("IN_REVIEW");
        await run(token, () => s.entries.recordReview("w", "e1", "u1", "approve"));
        expect(s.create.mock.calls[0][2]).toMatchObject({ body: `“City page” was approved by ${SHOWN}.` });
    });

    it("a person is still not told about their own change, and a job tells nobody", async () => {
        const own = service("APPROVED");
        await run(session, () => own.entries.publish("w", "e1", "u1", ["content.publish"]));
        const job = service("APPROVED");
        await job.entries.publish("w", "e1", undefined, ["content.publish"]);
        expect(own.create).not.toHaveBeenCalled();
        expect(job.create).not.toHaveBeenCalled();
        expect(job.createMany).not.toHaveBeenCalled();
    });
});

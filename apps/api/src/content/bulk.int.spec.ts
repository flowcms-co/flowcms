import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";
import type { Request } from "express";
import { PrismaClient } from "@flowcms/db";
import { requestContext } from "../common/request-context";
import { NotificationsService } from "../notifications/notifications.service";
import { PublishMailService } from "../notifications/publish-mail.service";
import { AuditService } from "../audit/audit.service";
import { JobsService } from "../jobs/jobs.service";
import { PluginsService } from "../plugins/plugins.service";
import { ContentEntriesService } from "./content-entries.service";
import { ContentSchedulerService } from "./content-scheduler.service";
import { RelationSyncService } from "./relation-sync.service";
import { BulkService, type BulkToken } from "./bulk.service";

/** Bulk upload and publish, and no mail for anything an API token does. Live Postgres (RUN_DB_TESTS). */
const RUN = process.env.RUN_DB_TESTS === "1";
const uniq = () => Math.random().toString(36).slice(2, 10);

describe.skipIf(!RUN)("API tokens: bulk jobs, and no mail (integration)", () => {
    const prisma = new PrismaClient();
    const noop = async () => {};
    const send = vi.fn(async () => ({ sent: true }));
    const mail = { sendTemplate: send, send };
    const dispatch = vi.fn(noop);
    const webhooks = { dispatch, room: noop };
    const redis = { enabled: false, client: null, tryAcquire: async () => true };
    const realtime = { emitToUser: () => {} };
    const cache = { delByPrefix: noop };
    const notifications = new NotificationsService(prisma as never, mail as never, realtime as never);
    const audit = new AuditService(prisma as never, redis as never, webhooks as never, mail as never);
    const plugins = new PluginsService(prisma as never);
    const relations = new RelationSyncService(prisma as never);
    let blockUnapproved = false;
    const approvals = {
        isEnforced: async () => blockUnapproved,
        assertCanPublish: async (_w: string, e: { status: string }, next: string) => {
            if (blockUnapproved && next === "PUBLISHED" && !["APPROVED", "SCHEDULED", "PUBLISHED"].includes(e.status)) throw new Error("needs approval");
        },
    };
    const entries = new ContentEntriesService(prisma as never, cache as never, notifications, webhooks as never, { dispatch: noop } as never, plugins, relations, approvals, undefined, audit);
    const jobs = new JobsService(prisma as never, redis as never, realtime as never, notifications);
    let workspaceId = "";
    let typeId = "";
    let userId = "";
    let reviewerId = "";
    let token: BulkToken & { createdById: string };
    const bulk = new BulkService(
        prisma as never,
        jobs,
        entries,
        { resolveType: async () => ({ id: typeId }) } as never,
        webhooks as never,
        cache as never,
        plugins,
        audit,
        approvals,
    );

    const settle = () => new Promise((r) => setTimeout(r, 300));
    const asToken = <T>(fn: () => Promise<T>) => requestContext.run({ apiToken: token, headers: {} } as unknown as Request, fn);
    const request = (lines: object[]) => {
        const body = Readable.from([gzipSync(lines.map((l) => JSON.stringify(l)).join("\n"))]) as unknown as Request;
        body.headers = { "content-type": "application/x-ndjson", "content-encoding": "gzip" };
        return body;
    };
    /** Create, upload, start and wait. */
    const job = async (input: { action: "upsert" | "publish"; fromJob?: string; approve?: boolean }, lines: object[] = [], as: BulkToken = token) => {
        const { id } = await bulk.create(as, { type: "page", ...input });
        const up = lines.length ? await bulk.upload(as, id, request(lines)) : null;
        await bulk.start(as, id);
        for (let n = 0; n < 600 && (await bulk.status(as, id)).status === "RUNNING"; n++) await new Promise((r) => setTimeout(r, 50));
        await settle();
        const { items } = await bulk.items(as, id, {});
        return { id, up, status: await bulk.status(as, id), items };
    };
    const page = (slug: string, body = "Hello") => ({ slug, title: slug, data: { body } });
    const row = (slug: string) => prisma.contentEntry.findFirstOrThrow({ where: { workspaceId, slug } });

    beforeAll(async () => {
        const id = uniq();
        workspaceId = (await prisma.workspace.create({ data: { name: `ws ${id}`, slug: `ws-${id}`, alertsEnabled: true, alertEmails: [`alerts-${id}@example.com`] } })).id;
        const role = await prisma.role.create({ data: { workspaceId, key: "admin", name: "Admin", permissions: ["*"] } });
        userId = (await prisma.user.create({ data: { email: `${id}@example.com`, notificationPrefs: { n7: true } } })).id;
        reviewerId = (await prisma.user.create({ data: { email: `r-${id}@example.com` } })).id;
        for (const u of [userId, reviewerId]) await prisma.membership.create({ data: { workspaceId, userId: u, roleId: role.id, publishMailAt: new Date(Date.now() - 3_600_000) } });
        typeId = (await prisma.contentType.create({ data: { workspaceId, name: "Page", apiId: "page", pluralApiId: "pages", kind: "COLLECTION", schema: { fields: [{ name: "title", type: "Text" }, { name: "body", type: "LongText", required: true }] } } })).id;
        const t = await prisma.apiToken.create({ data: { workspaceId, name: "Script", type: "AGENT", tokenHash: uniq(), prefix: "x", scopes: [], createdById: userId } });
        token = { ...t, createdById: userId };
        jobs.onModuleInit();
        bulk.onModuleInit();
    });
    beforeEach(() => {
        send.mockClear();
        dispatch.mockClear();
        blockUnapproved = false;
    });
    afterAll(async () => {
        await prisma.workspace.delete({ where: { id: workspaceId } }).catch(() => undefined);
        await prisma.user.deleteMany({ where: { id: { in: [userId, reviewerId] } } }).catch(() => undefined);
        await prisma.$disconnect();
    });

    it("uploads as drafts, per item, safely again, and publishes only what is listed", async () => {
        const first = await job({ action: "upsert" }, [page("a"), page("b"), page("c"), { slug: "bad slug!" }, { title: "no key" }, { slug: "x", status: "PUBLISHED" }]);
        expect(first.up).toMatchObject({ received: 4, rejected: 2 });
        expect(first.status).toMatchObject({ status: "DONE", counts: { created: 3, failed: 1 } });
        expect((await row("a")).status).toBe("DRAFT");
        expect(dispatch.mock.calls.filter((c) => (c as unknown[])[1] === "content.created")).toHaveLength(1);
        // The job's own notice to the token's creator is not mailed, by itself or in the digest.
        expect(await prisma.notification.count({ where: { workspaceId, userId, type: "job", viaToken: true } })).toBeGreaterThan(0);
        expect((await notifications.sendDigest(workspaceId, userId)).sent).toBe(false);
        expect(await prisma.contentVersion.count({ where: { entry: { workspaceId, slug: "a" } } })).toBe(1);

        const again = await job({ action: "upsert" }, [page("a"), page("b"), page("c")]);
        expect(again.status.counts).toEqual({ unchanged: 3 });

        const published = await job({ action: "publish" }, [{ slug: "a" }]);
        expect(published.status.counts).toEqual({ published: 1 });
        expect((await row("a")).status).toBe("PUBLISHED");
        expect((await row("b")).status).toBe("DRAFT");

        // An edit to a live page is staged, never shown until published again.
        const edit = await job({ action: "upsert" }, [page("a", "New words")]);
        expect(edit.items[0]).toMatchObject({ outcome: "updated", versionBefore: 2, versionAfter: 3 });
        const live = await row("a");
        expect((live.data as { body: string }).body).toBe("Hello");
        expect((live.draftData as { body: string }).body).toBe("New words");
        expect(await bulk.verify(token, edit.id)).toMatchObject({ written: 1, matching: 1, liveWithPendingDraft: 1, notWritten: 0 });
        expect(await prisma.auditLog.count({ where: { workspaceId, resourceId: live.id, actorRole: "API token" } })).toBeGreaterThanOrEqual(3);
        expect(send).not.toHaveBeenCalled();
    });

    it("publishes what an upload wrote, skipping anything edited since, approved with no review request and no mail", async () => {
        blockUnapproved = true;
        const up = await job({ action: "upsert" }, [page("d"), page("e")]);
        const refused = await job({ action: "publish", fromJob: up.id });
        expect(refused.status.counts).toEqual({ failed: 2 });
        await prisma.contentEntry.update({ where: { id: (await row("e")).id }, data: { data: { title: "e", body: "by a person" } } });
        const done = await job({ action: "publish", fromJob: up.id, approve: true });
        expect(done.status.counts).toEqual({ published: 1, skipped: 1 });
        expect((await row("e")).status).toBe("DRAFT");
        const d = await row("d");
        const actions = (await prisma.auditLog.findMany({ where: { workspaceId, resourceId: d.id } })).map((a) => a.action);
        expect(actions).toEqual(expect.arrayContaining(["content.create", "content.approve", "content.publish"]));
        expect(actions).not.toContain("content.submit");
        expect(send).not.toHaveBeenCalled();
    });

    it("finishes a job with nothing to do", async () => {
        const none = await job({ action: "publish" }, [{ nope: 1 }]);
        expect(none.status).toMatchObject({ status: "DONE", total: 0 });
    });

    it("needs the same scopes as the single-entry routes", async () => {
        const only = (scopes: string[]) => ({ ...token, scopes });
        await expect(bulk.create(only(["content.read"]), { type: "page", action: "upsert" })).rejects.toThrow(/content.update/);
        await expect(bulk.create(only(["content.create", "content.update"]), { type: "page", action: "publish" })).rejects.toThrow(/content.publish/);
        await expect(bulk.create(only(["content.publish"]), { type: "page", action: "publish", approve: true })).rejects.toThrow(/content.update/);
        await prisma.apiToken.update({ where: { id: token.id }, data: { scopes: ["content.create"] } });
        const made = await job({ action: "upsert" }, [page("f"), page("b", "changed")], only(["content.create", "content.read"]));
        expect(made.status.counts).toEqual({ created: 1, failed: 1 });
        await prisma.apiToken.update({ where: { id: token.id }, data: { scopes: [] } });
    });

    it("sends no mail for single-entry token calls, and batches their bell notices", async () => {
        await asToken(async () => {
            for (const slug of ["s1", "s2", "s3"]) {
                const e = await entries.create(workspaceId, null, { contentTypeId: typeId, slug, title: slug, data: { body: "x" } });
                await entries.update(workspaceId, e.id, { status: "IN_REVIEW" }, undefined, undefined, ["content.publish"]);
                await entries.recordReview(workspaceId, e.id, userId, "approve");
                await entries.publish(workspaceId, e.id);
                await entries.update(workspaceId, e.id, { data: { body: "y" } });
                await entries.publish(workspaceId, e.id);
                await entries.unpublish(workspaceId, e.id);
            }
        });
        await settle();
        const asked = await prisma.notification.findMany({ where: { workspaceId, userId: reviewerId, type: "review_requested", viaToken: true } });
        expect(asked).toHaveLength(1);
        expect(asked[0].body).toMatch(/and 2 more/);
        expect(send).not.toHaveBeenCalled();

        // Nor do the grouped publish summary or the digest pick them up.
        const summary = new PublishMailService(prisma as never, mail as never, redis as never);
        expect(await summary.run(new Date(Date.now() + 10 * 60_000))).toBe(0);
        expect((await notifications.sendDigest(workspaceId, reviewerId)).sent).toBe(false);
        expect(send).not.toHaveBeenCalled();
    });

    it("sends no mail when a token's schedule goes live", async () => {
        const id = await asToken(async () => {
            const e = await entries.create(workspaceId, null, { contentTypeId: typeId, slug: "later", title: "later", data: { body: "x" } });
            await entries.update(workspaceId, e.id, { status: "SCHEDULED", scheduledAt: new Date(Date.now() + 60_000).toISOString() }, undefined, undefined, ["content.publish"]);
            return e.id;
        });
        await prisma.contentEntry.update({ where: { id }, data: { scheduledAt: new Date(Date.now() - 1_000) } });
        await new ContentSchedulerService(prisma as never, redis as never, webhooks as never, cache as never).publishDue();
        await settle();
        expect((await prisma.contentEntry.findUniqueOrThrow({ where: { id } })).status).toBe("PUBLISHED");
        const summary = new PublishMailService(prisma as never, mail as never, redis as never);
        await prisma.membership.updateMany({ where: { workspaceId }, data: { publishMailAt: new Date(Date.now() - 60_000) } });
        expect(await summary.run(new Date(Date.now() + 10 * 60_000))).toBe(0);
        expect(send).not.toHaveBeenCalled();
    });

    it("still mails for what a person does", async () => {
        const e = await entries.create(workspaceId, userId, { contentTypeId: typeId, slug: "human", title: "human", data: { body: "x" } });
        await entries.update(workspaceId, e.id, { status: "IN_REVIEW" }, userId, undefined, ["content.publish"]);
        await settle();
        expect(send).toHaveBeenCalled();
    });

    it("keeps links between entries as the single-entry routes do", async () => {
        const target = async (slug: string) => (await entries.create(workspaceId, userId, { contentTypeId: typeId, slug, title: slug, data: { body: "x" } })).id;
        const [one, two] = [await target("t1"), await target("t2")];
        const linkType = (await prisma.contentType.create({ data: { workspaceId, name: "Linker", apiId: "linker", pluralApiId: "linkers", kind: "COLLECTION", schema: { fields: [{ name: "title", type: "Text" }, { name: "to", type: "Reference", multiple: true, referencedTypeId: typeId }] } } })).id;
        const pageType = typeId;
        const links = async (slug: string) => {
            const from = await prisma.contentEntry.findFirstOrThrow({ where: { workspaceId, slug, contentTypeId: linkType } });
            return (await prisma.entryRelation.findMany({ where: { fromId: from.id }, orderBy: { order: "asc" } })).map((r) => [r.fromField, r.toId, r.order]);
        };
        const single = await entries.create(workspaceId, userId, { contentTypeId: linkType, slug: "single", title: "single", data: { to: [one, "gone"] } });
        typeId = linkType;
        const line = (to: string[]) => [{ slug: "bulk", title: "bulk", data: { to } }];
        /** The same change both ways; the links must come out the same. */
        const both = async (to: string[]) => {
            await entries.update(workspaceId, single.id, { data: { to } } as never);
            const r = await job({ action: "upsert" }, line(to));
            expect(await links("bulk")).toEqual(await links("single"));
            return r;
        };
        await job({ action: "upsert" }, line([one, "gone"]));
        expect(await links("bulk")).toEqual(await links("single"));
        expect(await links("bulk")).toEqual([["to", one, 0]]);
        await both([two, one]);
        expect(await links("bulk")).toHaveLength(2);
        await entries.publish(workspaceId, single.id);
        await job({ action: "publish" }, [{ slug: "bulk" }]);
        await both([two]); // live: the links wait for the publish
        expect(await links("bulk")).toHaveLength(2);
        await entries.publish(workspaceId, single.id);
        await job({ action: "publish" }, [{ slug: "bulk" }]);
        expect(await links("bulk")).toEqual(await links("single"));
        expect(await links("bulk")).toEqual([["to", two, 0]]);

        // An entry at the version limit drops its oldest.
        const bulkEntry = await prisma.contentEntry.findFirstOrThrow({ where: { workspaceId, slug: "bulk" } });
        const last = (await prisma.contentVersion.findFirstOrThrow({ where: { entryId: bulkEntry.id }, orderBy: { versionNumber: "desc" } })).versionNumber;
        await prisma.contentVersion.createMany({ data: Array.from({ length: 50 - last }, (_, i) => ({ entryId: bulkEntry.id, data: {}, status: "PUBLISHED" as const, versionNumber: last + 1 + i })) });
        const over = await job({ action: "upsert" }, line([one]));
        expect(over.items[0]).toMatchObject({ outcome: "updated", versionAfter: 51 });
        const kept = await prisma.contentVersion.findMany({ where: { entryId: bulkEntry.id }, orderBy: { versionNumber: "asc" } });
        expect([kept.length, kept[0].versionNumber]).toEqual([50, 2]);
        typeId = pageType;
    });

    it("runs several batches side by side, each entry once", async () => {
        const lines = Array.from({ length: 1_700 }, (_, i) => page(`many-${i}`));
        const made = await job({ action: "upsert" }, [...lines, { ...lines[0], slug: "many-0 " }]);
        expect(made.status.status).toBe("DONE");
        expect(made.status.counts).toMatchObject({ created: 1_700, failed: 1 });
        expect(await prisma.contentEntry.count({ where: { workspaceId, slug: { startsWith: "many-" } } })).toBe(1_700);
    });
});

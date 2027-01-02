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
import { ContentJobHandlers } from "./content-job.handlers";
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
    const entries = new ContentEntriesService(prisma as never, cache as never, notifications, webhooks as never, { dispatch: noop } as never, plugins, relations, approvals, undefined, audit, { rulesFor: async (s: unknown) => (s as { contentRules?: never }).contentRules ?? null } as never);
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
    const job = async (input: { action: "upsert" | "publish"; fromJob?: string; approve?: boolean; includeOthers?: boolean }, lines: object[] = [], as: BulkToken = token) => {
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

    const ofType = async (slug: string) => prisma.contentEntry.findFirstOrThrow({ where: { workspaceId, contentTypeId: typeId, slug } });
    const person = (id: string, body: string) => entries.update(workspaceId, id, { data: { body } } as never, userId);
    /** The same job row the runner works from, for calling a batch directly. */
    const staged = async (lines: object[]) => {
        const { id } = await bulk.create(token, { type: "page", action: "publish" });
        await bulk.upload(token, id, request(lines));
        const row = await prisma.bulkImport.findUniqueOrThrow({ where: { id } });
        const seqs = (await prisma.bulkItem.findMany({ where: { importId: id }, orderBy: { seq: "asc" } })).map((i) => i.seq);
        const run = () => asToken(() => (bulk as unknown as { batch: (j: unknown, t: unknown, s: bigint[]) => Promise<unknown[]> }).batch(row, token, seqs));
        return { id, run };
    };

    it("fromJob never publishes someone else's draft or pending edit unless asked", async () => {
        const human = await entries.create(workspaceId, userId, { contentTypeId: typeId, slug: "o-draft", title: "o-draft", data: { body: "theirs" } });
        await job({ action: "upsert" }, [page("o-live"), page("o-mine"), page("o-down"), page("o-same")]);
        await job({ action: "publish" }, [{ slug: "o-live" }, { slug: "o-down" }]);
        const live = await ofType("o-live");
        await person(live.id, "their pending words");
        const up = await job({ action: "upsert" }, [{ slug: "o-draft", data: { extra: 1 } }, { slug: "o-live", title: "new title" }, page("o-mine", "mine"), page("o-down", "again"), page("o-same")]);
        // Taken down by a person after the upload.
        await entries.unpublish(workspaceId, (await ofType("o-down")).id, userId);
        const out = await job({ action: "publish", fromJob: up.id });
        expect(out.status.counts).toEqual({ published: 2, skipped: 3 });
        expect(out.items.filter((i) => i.outcome === "skipped").map((i) => i.slug).sort()).toEqual(["o-down", "o-draft", "o-live"]);
        expect((await prisma.contentEntry.findUniqueOrThrow({ where: { id: human.id } })).status).toBe("DRAFT");
        expect(((await ofType("o-live")).data as { body: string }).body).toBe("Hello");

        // Sent again, unchanged: still theirs.
        const again = await job({ action: "upsert" }, [{ slug: "o-draft", data: { extra: 1 } }]);
        expect((await job({ action: "publish", fromJob: again.id })).status.counts).toEqual({ skipped: 1 });
        expect((await job({ action: "publish", fromJob: again.id, includeOthers: true })).status.counts).toEqual({ published: 1 });
    });

    it("drops a draft left on a page that isn't live when writing its data", async () => {
        await job({ action: "upsert" }, [page("st-bulk"), page("st-single")]);
        for (const slug of ["st-bulk", "st-single"]) await prisma.contentEntry.update({ where: { id: (await ofType(slug)).id }, data: { draftData: { title: slug, body: "old leftover" }, draftApproved: true } });
        await job({ action: "upsert" }, [page("st-bulk")]); // same as `data`: still clears it
        await entries.update(workspaceId, (await ofType("st-single")).id, { data: { body: "Hello" } } as never, userId);
        for (const slug of ["st-bulk", "st-single"]) {
            expect(await ofType(slug)).toMatchObject({ draftData: null, draftApproved: false });
            await job({ action: "publish" }, [{ slug }]);
            expect(((await ofType(slug)).data as { body: string }).body).toBe("Hello");
        }
    });

    it("two runs of one job write each entry once", async () => {
        const slugs = Array.from({ length: 60 }, (_, i) => `twice-${i}`);
        await job({ action: "upsert" }, slugs.map((s) => page(s)));
        const { id, run } = await staged(slugs.map((slug) => ({ slug })));
        await Promise.all([run(), run(), run()]);
        expect((await bulk.status(token, id)).counts).toEqual({ published: 60 });
        expect(await prisma.contentVersion.count({ where: { entry: { workspaceId, slug: { startsWith: "twice-" } } } })).toBe(120);
        expect(await prisma.auditLog.count({ where: { workspaceId, action: "content.publish", slug: { startsWith: "twice-" } } })).toBe(60);
    });

    it("does not undo an unpublish that lands while a batch is running", async () => {
        await job({ action: "upsert" }, [page("down")]);
        await job({ action: "publish" }, [{ slug: "down" }]);
        const e = await ofType("down");
        await person(e.id, "pending");
        const { id, run } = await staged([{ slug: "down" }]);
        let batch!: Promise<unknown>;
        await prisma.$transaction(async (tx) => {
            await tx.contentEntry.update({ where: { id: e.id }, data: { status: "DRAFT", publishedAt: null } });
            batch = run();
            await new Promise((r) => setTimeout(r, 400));
        });
        await batch;
        expect((await ofType("down")).status).toBe("DRAFT");
        expect((await bulk.status(token, id)).counts).toEqual({ skipped: 1 });
    });

    it("refuses a new page with no title, a wrong slug beside an id, and an unknown locale", async () => {
        await job({ action: "upsert" }, [page("named")]);
        const e = await ofType("named");
        const r = await job({ action: "upsert" }, [{ slug: "no-title", data: { body: "x" } }, { slug: "from-data", data: { body: "x", title: "From data" } }, { id: e.id, slug: "other", data: { body: "y" } }]);
        expect(r.status.counts).toEqual({ created: 1, failed: 2 });
        expect(r.items[0].error).toMatch(/title/);
        await expect(bulk.create(token, { type: "page", action: "upsert", locale: "zz" })).rejects.toThrow(/locale/);
    });

    it("leaves items waiting on a database hiccup, and tells the webhook once", async () => {
        const spy = vi.spyOn(plugins, "beforeSaveFor").mockRejectedValue(Object.assign(new Error("Can't reach database server"), { code: "P1001" }));
        const { id } = await job({ action: "upsert" }, [page("retry")]);
        expect((await bulk.status(token, id)).counts).toEqual({ pending: 1 });
        spy.mockRestore();
        await bulk.start(token, id);
        for (let n = 0; n < 200 && (await bulk.status(token, id)).status !== "DONE"; n++) await new Promise((r) => setTimeout(r, 50));
        expect((await bulk.status(token, id)).counts).toEqual({ created: 1 });
        await bulk.upload(token, id, request([page("retry-2")]));
        dispatch.mockClear();
        await bulk.start(token, id);
        await settle();
        const sent = dispatch.mock.calls.map((c) => (c as unknown[])[2] as { count: number });
        expect(sent.map((p) => p.count)).toEqual([1]);
    });

    it("builds city page slugs as the single-entry routes do", async () => {
        const make = async (apiId: string, name: string) =>
            (await prisma.contentType.create({ data: { workspaceId, name, apiId, pluralApiId: `${apiId}s`, kind: "COLLECTION", schema: { fields: [{ name: "title", type: "Text" }] } } })).id;
        const [serviceType, cityType] = [await make("service", "Service"), await make("city", "City")];
        const ref = async (contentTypeId: string, slug: string) => (await entries.create(workspaceId, userId, { contentTypeId, slug, title: slug, data: {} })).id;
        const plumbing = await ref(serviceType, "plumbing");
        const [austin, dallas, waco] = [await ref(cityType, "austin-tx"), await ref(cityType, "dallas-tx"), await ref(cityType, "waco-tx")];
        const schema = {
            slugPattern: "{service.slug}-{city.slug}",
            fields: [{ name: "title", type: "Text" }, { name: "body", type: "LongText" }, { name: "service", type: "Reference", referencedTypeId: serviceType }, { name: "city", type: "Reference", referencedTypeId: cityType }],
        };
        const cityPage = (await prisma.contentType.create({ data: { workspaceId, name: "City page", apiId: "citypage", pluralApiId: "citypages", kind: "COLLECTION", schema } })).id;
        const pageType = typeId;
        typeId = cityPage;
        const line = (city: string, body = "Hello") => ({ title: "Plumbing", data: { body, service: plumbing, city } });
        const slugs = async () => (await prisma.contentEntry.findMany({ where: { workspaceId, contentTypeId: cityPage }, orderBy: { slug: "asc" } })).map((e) => e.slug);

        const single = await entries.create(workspaceId, userId, { contentTypeId: cityPage, slug: "typed-is-ignored", title: "Plumbing", data: { body: "Hello", service: plumbing, city: austin } });
        const made = await job({ action: "upsert" }, [line(dallas), { slug: "plumbing-waco-tx", ...line(waco) }, { slug: "wrong", ...line(austin, "x") }, { title: "No city", data: { service: plumbing } }]);
        expect(single.slug).toBe("plumbing-austin-tx");
        expect(made.status.counts).toEqual({ created: 2, failed: 2 });
        expect(await slugs()).toEqual(["plumbing-austin-tx", "plumbing-dallas-tx", "plumbing-waco-tx"]);

        // The same lines again make nothing new, and an existing page is found by what it is built from.
        const again = await job({ action: "upsert" }, [line(dallas), line(austin), line(dallas, "Changed")]);
        expect(again.status.counts).toEqual({ unchanged: 2, skipped: 1 });
        expect(await slugs()).toHaveLength(3);

        const published = await job({ action: "publish" }, [{ slug: "plumbing-dallas-tx" }, { id: single.id }]);
        expect(published.status.counts).toEqual({ published: 2 });

        const twins = await job({ action: "upsert" }, [line(await ref(cityType, "tyler-tx")), { title: "Plumbing", data: { ...line("").data, city: (await prisma.contentEntry.findFirstOrThrow({ where: { workspaceId, slug: "tyler-tx" } })).id, body: "twin" } }]);
        expect(twins.status.counts).toEqual({ created: 1, skipped: 1 });

        // A changed part moves the page, past a taken slug, exactly as PATCH does.
        const moved = await job({ action: "upsert" }, [{ slug: "plumbing-waco-tx", data: { city: dallas } }]);
        expect(moved.items[0]).toMatchObject({ outcome: "updated", slug: "plumbing-dallas-tx-01" });
        const patched = await entries.update(workspaceId, single.id, { data: { city: dallas } } as never, userId);
        expect(patched.slug).toBe("plumbing-dallas-tx-02");
        typeId = pageType;
    });

    it("keeps a scheduled page's pending edit when only some fields are sent", async () => {
        const schema = { fields: [{ name: "title", type: "Text" }, { name: "body", type: "LongText" }, { name: "extra", type: "Text" }] };
        const schedType = (await prisma.contentType.create({ data: { workspaceId, name: "Sched", apiId: "sched", pluralApiId: "scheds", kind: "COLLECTION", schema } })).id;
        const pageType = typeId;
        typeId = schedType;
        const at = new Date(Date.now() + 86_400_000);
        const make = async (slug: string) => {
            const e = await entries.create(workspaceId, userId, { contentTypeId: schedType, slug, title: slug, data: { body: "old" } });
            await prisma.contentEntry.update({ where: { id: e.id }, data: { status: "SCHEDULED", scheduledAt: at, draftData: { title: slug, body: "their pending words" } } });
            return e.id;
        };
        const [byBulk, bySingle] = [await make("sc-bulk"), await make("sc-single")];
        const same = await make("sc-same");

        const up = await job({ action: "upsert" }, [{ slug: "sc-bulk", data: { extra: "new" } }, { slug: "sc-same", data: { body: "their pending words" } }]);
        expect(up.status.counts).toEqual({ updated: 1, unchanged: 1 });
        await entries.update(workspaceId, bySingle, { data: { extra: "new" } } as never, userId);
        for (const id of [byBulk, bySingle]) {
            const e = await prisma.contentEntry.findUniqueOrThrow({ where: { id } });
            expect(e).toMatchObject({ status: "SCHEDULED", scheduledAt: at, draftData: null, data: { body: "their pending words", extra: "new" } });
        }
        // Nothing new was sent: the pending edit stays where it is.
        expect((await prisma.contentEntry.findUniqueOrThrow({ where: { id: same } })).draftData).toMatchObject({ body: "their pending words" });
        // It is still someone else's work.
        expect((await job({ action: "publish", fromJob: up.id })).status.counts).toEqual({ skipped: 2 });
        typeId = pageType;
    });

    it("a status change alone checks and records `data`, not the pending edit", async () => {
        const make = async (slug: string, data: object) => {
            const e = await entries.create(workspaceId, userId, { contentTypeId: typeId, slug, title: slug, data: { body: "old" } });
            await prisma.contentEntry.update({ where: { id: e.id }, data: { status: "SCHEDULED", scheduledAt: new Date(Date.now() + 86_400_000), data: { title: slug, ...data }, draftData: { title: slug, body: "pending" } } });
            return e.id;
        };
        const publish = (id: string) => entries.update(workspaceId, id, { status: "PUBLISHED" } as never, userId, undefined, ["content.publish"]);
        const ok = await make("status-only", { body: "old" });
        await publish(ok);
        const e = await prisma.contentEntry.findUniqueOrThrow({ where: { id: ok }, include: { versions: { orderBy: { versionNumber: "desc" }, take: 1 } } });
        expect(e).toMatchObject({ status: "PUBLISHED", data: { body: "old" }, draftData: { body: "pending" } });
        expect(e.versions[0].data).toEqual(e.data);
        // Required `body` is only in the pending edit: the page that would go live lacks it.
        await expect(publish(await make("status-incomplete", {}))).rejects.toThrow(/Validation failed/);
    });

    it("Tidy all and Fill alt text keep a scheduled page's pending edit", async () => {
        const schema = { contentRules: { fields: {} }, fields: [{ name: "title", type: "Text" }, { name: "body", type: "Rich text" }] };
        const altType = (await prisma.contentType.create({ data: { workspaceId, name: "Tidied", apiId: "tidied", pluralApiId: "tidieds", kind: "COLLECTION", schema } })).id;
        const key = `${uniq()}.webp`;
        await prisma.media.create({ data: { workspaceId, filename: key, url: `/media/${key}`, mimeType: "image/webp", size: 1, alt: "A red square" } });
        const img = `<img src="/media/${key}">`;
        const make = async (slug: string) => {
            const e = await entries.create(workspaceId, userId, { contentTypeId: altType, slug, title: slug, data: { body: "<p>old</p>" } });
            const at = { status: "SCHEDULED" as const, scheduledAt: new Date(Date.now() + 86_400_000) };
            await prisma.contentEntry.update({ where: { id: e.id }, data: { ...at, data: { title: slug, body: `<p>old</p>${img}` }, draftData: { title: slug, body: `<p>pending  words</p><p>&nbsp;</p>${img}` } } });
            return e.id;
        };
        const body = async (id: string) => {
            const e = await prisma.contentEntry.findUniqueOrThrow({ where: { id } });
            expect(e).toMatchObject({ status: "SCHEDULED", draftData: null });
            return (e.data as { body: string }).body;
        };
        const tidied = await make("tidy-me");
        expect(await entries.tidyEntry(workspaceId, tidied, userId)).toMatchObject({ changed: true });
        expect(await body(tidied)).toContain("<p>pending words</p>");

        const filled = await make("alt-me");
        const handlers = new ContentJobHandlers(jobs, entries, prisma as never, {} as never, {} as never);
        await (handlers as unknown as { fillAltFromAssets: (j: object, h: object) => Promise<unknown> }).fillAltFromAssets({ workspaceId, userId }, { setTotal: noop, progress: noop });
        expect(await body(filled)).toMatch(/pending.*A red square/);
    });

    it("updates pages that link to each other without a deadlock", async () => {
        const pageType = typeId;
        const webType = (await prisma.contentType.create({ data: { workspaceId, name: "Web", apiId: "web", pluralApiId: "webs", kind: "COLLECTION", schema: { fields: [{ name: "title", type: "Text" }] } } })).id;
        await prisma.contentType.update({ where: { id: webType }, data: { schema: { fields: [{ name: "title", type: "Text" }, { name: "to", type: "Reference", referencedTypeId: webType }] } } });
        typeId = webType;
        const slugs = Array.from({ length: 500 }, (_, i) => `web-${i}`);
        await job({ action: "upsert" }, slugs.map((slug) => ({ slug, title: slug, data: {} })));
        const ids = new Map((await prisma.contentEntry.findMany({ where: { workspaceId, contentTypeId: webType } })).map((e) => [e.slug, e.id]));
        const warn = vi.spyOn((bulk as unknown as { logger: { warn: (m: string) => void } }).logger, "warn");
        const out = await job({ action: "upsert" }, slugs.map((slug, i) => ({ slug, data: { to: ids.get(slugs[(i + 250) % 500]) } })));
        expect(out.status.counts).toEqual({ updated: 500 });
        expect(warn).not.toHaveBeenCalled();
        warn.mockRestore();
        typeId = pageType;
    });

    it("says DONE only once the next job can start", async () => {
        const { id } = await bulk.create(token, { type: "page", action: "upsert" });
        await bulk.upload(token, id, request([page("next-1")]));
        dispatch.mockImplementationOnce(() => new Promise<void>((r) => setTimeout(r, 300)));
        await bulk.start(token, id);
        while ((await bulk.status(token, id)).status === "RUNNING") await new Promise((r) => setTimeout(r, 5));
        const next = await bulk.create(token, { type: "page", action: "publish", fromJob: id });
        await expect(bulk.start(token, next.id)).resolves.toMatchObject({ pending: 1 });
        while ((await bulk.status(token, next.id)).status === "RUNNING") await new Promise((r) => setTimeout(r, 20));
    });
});

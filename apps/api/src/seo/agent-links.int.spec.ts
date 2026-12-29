import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@flowcms/db";
import { AssetsService } from "../assets/assets.service";
import { AuditService } from "../audit/audit.service";
import { requestContext } from "../common/request-context";
import { ContentEntriesService } from "../content/content-entries.service";
import { SeoService } from "./seo.service";
import { SitePagesService } from "./site-pages.service";

/* eslint-disable @typescript-eslint/no-explicit-any */
/** Applying a suggestion as an API token, against a live Postgres (gated on RUN_DB_TESTS): draft only, no lost edits. */
const RUN = process.env.RUN_DB_TESTS === "1";
const uniq = () => Math.random().toString(36).slice(2, 10);

describe.skipIf(!RUN)("link suggestions applied by a token (integration)", () => {
    const prisma = new PrismaClient();
    const noop = async () => {};
    const audit = new AuditService(prisma as never, { tryAcquire: async () => true } as never, { dispatch: noop } as never, { send: async () => ({}) } as never);
    const entries = new ContentEntriesService(
        prisma as never,
        { delByPrefix: noop } as never,
        { create: noop, createMany: noop, reviewers: async () => [] } as never,
        { dispatch: noop } as never,
        { dispatch: noop } as never,
        { runBeforeSave: async (_w: string, ctx: { data: Record<string, unknown> }) => ctx.data } as never,
        { syncEntry: noop } as never,
        undefined,
        undefined,
        audit,
    );
    const cache = { wrap: async (_k: string, _t: number, fn: () => unknown) => fn(), get: async () => null, delByPrefix: noop };
    const seo = new SeoService(prisma as never, null as never, null as never, entries, cache as never, new SitePagesService(prisma as never));
    (seo as any).crawl = async () => null;

    let workspaceId = "";
    let otherWorkspaceId = "";
    let typeId = "";
    let otherTypeId = "";
    const tokenId = `tok-${uniq()}`;

    const BODY = "<p>We handle gutter cleaning and storm damage work.</p>";
    const schema = { routePattern: "/services/{slug}", fields: [{ name: "body", type: "Rich text" }, { name: "note", type: "Text" }] };

    const makeWorkspace = async () => {
        const id = uniq();
        const ws = await prisma.workspace.create({ data: { name: `ws ${id}`, slug: `ws-${id}` } });
        const type = await prisma.contentType.create({ data: { workspaceId: ws.id, name: "Service", apiId: "service", pluralApiId: "services", kind: "COLLECTION", schema } });
        return { ws: ws.id, type: type.id };
    };
    const page = (title: string, extra: Record<string, unknown> = {}, ws = workspaceId, type = typeId) =>
        prisma.contentEntry.create({ data: { workspaceId: ws, contentTypeId: type, slug: `${title.toLowerCase().replace(/\s+/g, "-")}-${uniq()}`, status: "PUBLISHED", publishedAt: new Date("2030-01-01"), data: { title, body: BODY }, ...extra } as never });
    const row = (id: string) => prisma.contentEntry.findUniqueOrThrow({ where: { id } });

    /** As the agent controller calls it, inside that token's request. */
    const asToken = <T>(fn: () => Promise<T>) => requestContext.run({ ip: "203.0.113.5", headers: {}, apiToken: { id: tokenId, name: "Link job" } } as never, fn);
    const apply = (sourceId: string, targetId: string, anchor: string) =>
        asToken(() => seo.applyInternalLink(workspaceId, undefined, { sourceId, targetId, anchor }, { permissions: [] }, { publishedOnly: true }));

    /** Run `between` once `n` applies have read their page and none has saved yet. */
    const gated = async <T>(n: number, between: () => Promise<unknown>, run: () => Promise<T>): Promise<T> => {
        const real = entries.update.bind(entries);
        let waiting = 0;
        let open!: () => void;
        const gate = new Promise<void>((r) => (open = r));
        entries.update = (async (...args: Parameters<typeof real>) => {
            if (++waiting === n) {
                entries.update = real;
                await between();
                open();
            }
            await gate;
            return real(...args);
        }) as typeof real;
        try {
            return await run();
        } finally {
            entries.update = real;
        }
    };

    beforeAll(async () => {
        const a = await makeWorkspace();
        const b = await makeWorkspace();
        [workspaceId, typeId, otherWorkspaceId, otherTypeId] = [a.ws, a.type, b.ws, b.type];
    });
    afterAll(async () => {
        for (const id of [workspaceId, otherWorkspaceId]) await prisma.workspace.delete({ where: { id } }).catch(() => undefined);
        await prisma.$disconnect();
    });

    it("writes the draft only and logs the token, not a user", async () => {
        const source = await page("Source");
        const target = await page("Gutter cleaning");
        const before = await row(source.id);
        const r = await apply(source.id, target.id, "gutter cleaning");
        expect(r).toMatchObject({ ok: true, alreadyLinked: false });
        const after = await row(source.id);
        for (const k of ["data", "status", "publishedAt", "scheduledAt", "slug", "lastEditorId"] as const) expect(after[k]).toEqual(before[k]);
        expect((after.draftData as { body: string }).body).toContain(`<a href="${r.url}">gutter cleaning</a>`);
        expect(after.draftApproved).toBe(false);
        const log = await prisma.auditLog.findMany({ where: { workspaceId, resourceId: source.id, action: "content.edit" } });
        expect(log).toHaveLength(1);
        expect(log[0]).toMatchObject({ tokenId, userId: null });
    });

    it("lists suggestions without any Search Console number", async () => {
        const source = await page("Lister");
        await page("Storm damage");
        const real = (seo as any).impressionsByPath;
        const ws = await prisma.contentEntry.findMany({ where: { workspaceId }, select: { slug: true } });
        (seo as any).impressionsByPath = async () => new Map(ws.map((e) => [`/services/${e.slug}`, 987654]));
        try {
            const list = await seo.internalLinks(workspaceId, false);
            expect(list.opportunities.some((o) => o.sourceId === source.id)).toBe(true);
            const json = JSON.stringify(list);
            expect(json).not.toMatch(/"[^"]*(impression|click|position|ctr)[^"]*":/i);
            expect(json).not.toContain("987654");
        } finally {
            (seo as any).impressionsByPath = real;
        }
    });

    it("writes nothing when the save fails a field rule", async () => {
        const strict = await prisma.contentType.create({ data: { workspaceId, name: "Short", apiId: `short${uniq()}`, pluralApiId: `shorts${uniq()}`, kind: "COLLECTION", schema: { routePattern: "/short/{slug}", fields: [{ name: "body", type: "Rich text", validation: { maxLength: BODY.length } }] } } });
        const source = await page("Full", {}, workspaceId, strict.id);
        const target = await page("Gutter cleaning");
        const before = await row(source.id);
        await expect(apply(source.id, target.id, "gutter cleaning")).rejects.toMatchObject({ status: 400 });
        expect(await row(source.id)).toEqual(before);
    });

    it("cannot read or link across workspaces", async () => {
        const mine = await page("Mine");
        const theirs = await page("Theirs", {}, otherWorkspaceId, otherTypeId);
        const theirTarget = await page("Storm damage", {}, otherWorkspaceId, otherTypeId);
        const before = [await row(mine.id), await row(theirs.id)];
        await expect(apply(theirs.id, theirTarget.id, "storm damage")).rejects.toThrow("Source page not found.");
        await expect(apply(mine.id, theirTarget.id, "storm damage")).rejects.toThrow("Target page not found.");
        expect([await row(mine.id), await row(theirs.id)]).toEqual(before);
    });

    it("answers 409 and writes nothing for a page that is not published", async () => {
        const target = await page("Gutter cleaning");
        for (const status of ["DRAFT", "IN_REVIEW", "APPROVED", "SCHEDULED", "ARCHIVED"]) {
            const source = await page(`Source ${status}`, { status, scheduledAt: status === "SCHEDULED" ? new Date("2090-01-01") : null });
            const before = await row(source.id);
            await expect(apply(source.id, target.id, "gutter cleaning")).rejects.toMatchObject({ status: 409 });
            // Already linked means nothing to save; the answer is still 409.
            await prisma.contentEntry.update({ where: { id: source.id }, data: { data: { body: `<p><a href="/services/${target.slug}">gutter cleaning</a></p>` }, updatedAt: before.updatedAt } });
            await expect(apply(source.id, target.id, "gutter cleaning")).rejects.toMatchObject({ status: 409 });
            expect((await row(source.id)).draftData).toBeNull();
        }
    });

    it("of two applies on one page at once, one saves and the other retries without losing it", async () => {
        const source = await page("Busy");
        const a = await page("Gutter cleaning");
        const b = await page("Storm damage");
        const links = [[a.id, "gutter cleaning"], [b.id, "storm damage"]] as const;
        const out = await gated(2, noop, () => Promise.allSettled(links.map(([id, anchor]) => apply(source.id, id, anchor))));
        expect(out.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        const lost = out.findIndex((r) => r.status === "rejected");
        expect((out[lost] as PromiseRejectedResult).reason).toMatchObject({ status: 409 });
        await apply(source.id, links[lost][0], links[lost][1]);
        const body = ((await row(source.id)).draftData as { body: string }).body;
        expect(body).toContain(">gutter cleaning</a>");
        expect(body).toContain(">storm damage</a>");
    });

    it("does not overwrite an editor save made between its read and its write", async () => {
        const source = await page("Edited");
        const target = await page("Gutter cleaning");
        const edited = "<p>The editor rewrote gutter cleaning here.</p>";
        await expect(gated(1, () => entries.update(workspaceId, source.id, { data: { body: edited } } as never), () => apply(source.id, target.id, "gutter cleaning"))).rejects.toMatchObject({ status: 409 });
        expect(((await row(source.id)).draftData as { body: string }).body).toBe(edited);
    });

    it("checks the status again at the save, not only at the read", async () => {
        const source = await page("Scheduled meanwhile");
        const target = await page("Gutter cleaning");
        const before = await row(source.id);
        // Same updatedAt, so only the status check can refuse it.
        const reschedule = () => prisma.contentEntry.update({ where: { id: source.id }, data: { status: "SCHEDULED", scheduledAt: new Date("2090-01-01"), updatedAt: before.updatedAt } });
        await expect(gated(1, reschedule, () => apply(source.id, target.id, "gutter cleaning"))).rejects.toThrow("Only a published page");
        const after = await row(source.id);
        expect(after.data).toEqual(before.data);
        expect(after.draftData).toBeNull();
    });

    it("answers 409 when the page's image is replaced between its read and its write, and keeps the new file", async () => {
        const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
        const storage = { put: noop, publicUrl: (k: string) => `/media/${k}`, delete: noop };
        const assets = new AssetsService(prisma as never, {} as never, storage as never);
        const oldKey = `${uniq()}.png`;
        const media = await prisma.media.create({ data: { workspaceId, filename: "photo.png", url: `/media/${oldKey}`, mimeType: "image/png", size: 1 } });
        const source = await page("Pictured", { data: { title: "Pictured", body: `${BODY}<p><img src="/media/${oldKey}"></p>` } });
        const target = await page("Gutter cleaning");
        const swap = () => assets.replace(workspaceId, media.id, { originalname: "new.png", mimetype: "image/png", size: PNG.length, buffer: PNG });
        await expect(gated(1, swap, () => apply(source.id, target.id, "gutter cleaning"))).rejects.toMatchObject({ status: 409 });
        const after = await row(source.id);
        expect(JSON.stringify(after.data)).not.toContain(oldKey);
        expect(after.draftData).toBeNull();
        expect(Math.abs(after.updatedAt.getTime() - Date.now())).toBeLessThan(60_000);
    });

    it("the scan and apply leave alone a banner that shows no links and a plain text field", async () => {
        const type = await prisma.contentType.create({
            data: {
                workspaceId, name: "Banner", apiId: `banner${uniq()}`, pluralApiId: `banners${uniq()}`, kind: "COLLECTION",
                schema: {
                    routePattern: "/banner/{slug}",
                    fields: [{ name: "top", type: "Component", fields: [{ name: "line", type: "Rich text" }] }, { name: "note", type: "Text" }, { name: "body", type: "Rich text" }],
                    contentRules: { fields: { "top.line": { noLinks: true } } },
                },
            },
        });
        const HTML = "<p>Ask about roof flashing repair.</p>";
        const hidden = await page("Banner only", { data: { title: "Banner only", top: { line: HTML }, note: HTML } }, workspaceId, type.id);
        const shown = await page("Body too", { data: { title: "Body too", top: { line: HTML }, body: HTML } }, workspaceId, type.id);
        const target = await page("Roof flashing repair", { data: { title: "Roof flashing repair" } });
        const list = await seo.internalLinks(workspaceId);
        const offered = list.opportunities.filter((o) => o.targetId === target.id && o.anchor).map((o) => o.sourceId);
        expect(offered).toEqual([shown.id]);
        const before = await row(hidden.id);
        await expect(apply(hidden.id, target.id, "roof flashing repair")).rejects.toMatchObject({ status: 400 });
        expect(await row(hidden.id)).toEqual(before);
    });
});

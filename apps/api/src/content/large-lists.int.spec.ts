import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PrismaClient } from "@flowcms/db";
import { ContentEntriesController } from "./content-entries.controller";
import { ContentEntriesService } from "./content-entries.service";
import { ContentJobHandlers } from "./content-job.handlers";
import { ContentListService, type EntryPageQuery } from "./content-list.service";
import { PublicQueryService } from "./public-query.service";

/**
 * Lists, "select all" and the public API read through indexes written for very large
 * workspaces (gated on RUN_DB_TESTS). Each answer is compared with a plain in-memory
 * filter and sort of the same entries.
 */
const RUN = process.env.RUN_DB_TESTS === "1";
const uniq = () => Math.random().toString(36).slice(2, 10);
const STATUSES = ["DRAFT", "IN_REVIEW", "PUBLISHED", "SCHEDULED"] as const;

describe.skipIf(!RUN)("large lists (integration)", () => {
    const prisma = new PrismaClient();
    const cache = { get: async () => null, set: async () => undefined, wrap: async (_k: string, _t: number, fn: () => unknown) => fn() };
    const lists = new ContentListService(prisma as never, undefined, cache as never);
    const pub = new PublicQueryService(prisma as never, cache as never);
    let ws = "";
    const types: string[] = [];
    type E = Awaited<ReturnType<typeof load>>[number];
    const load = () => prisma.contentEntry.findMany({ where: { workspaceId: ws } });
    let all: E[] = [];
    const title = (e: E) => e.title?.trim().slice(0, 200).toLowerCase() ?? null;

    beforeAll(async () => {
        ws = (await prisma.workspace.create({ data: { name: "Lists", slug: `ws-${uniq()}` } })).id;
        for (const [name, pageType] of [["City", "city"], ["Post", "post"], ["Tag", "reference"]]) {
            const t = await prisma.contentType.create({ data: { workspaceId: ws, name, apiId: `${name.toLowerCase()}${uniq()}`, pluralApiId: "x", kind: "COLLECTION", schema: { pageType, fields: [{ name: "title", type: "Text" }] } } });
            types.push(t.id);
        }
        const day = (n: number) => new Date(Date.UTC(2026, 0, 1 + n));
        await prisma.contentEntry.createMany({
            data: Array.from({ length: 300 }, (_, i) => {
                const status = STATUSES[i % 7 < 4 ? i % 4 : 0];
                return {
                    workspaceId: ws,
                    contentTypeId: types[i % 3],
                    status,
                    slug: `page-${i}`,
                    locale: i % 5 ? "en" : "fr",
                    authorId: i % 4 === 0 ? null : `user-${i % 3}`,
                    authorOverrideId: i % 11 === 0 ? "user-9" : null,
                    data: { ...(i % 17 ? { title: `${i % 2 ? "Baker" : "tailor"} 100%_${(i * 37) % 50}` } : {}), ...(i % 3 ? { seoScore: i % 20 } : {}), ...(i % 10 ? {} : { views: "many" }) },
                    publishedAt: status === "PUBLISHED" ? day(i % 9) : null,
                    scheduledAt: status === "SCHEDULED" ? day(100 + (i % 9)) : null,
                };
            }),
        });
        // Rows that share a moment, as after a bulk change.
        await prisma.$executeRaw`UPDATE "ContentEntry" SET "updatedAt" = '2026-05-01'::timestamp + (length("slug") || ' days')::interval WHERE "workspaceId" = ${ws}`;
        all = await load();
    });
    afterAll(async () => {
        await prisma.workspace.delete({ where: { id: ws } }).catch(() => undefined);
        await prisma.$disconnect();
    });

    const KEYS: Record<string, (e: E) => unknown> = {
        updated: (e) => +e.updatedAt,
        published: (e) => (e.publishedAt ? +e.publishedAt : null),
        title,
        seoScore: (e) => (e.data as { seoScore?: number }).seoScore ?? null,
        date: (e) => +(e.scheduledAt ?? e.publishedAt ?? NaN) || null,
    };
    const expected = (keep: (e: E) => boolean, sort: string, dir: "asc" | "desc") => {
        const key = KEYS[sort];
        const s = dir === "asc" ? 1 : -1;
        const cmp = (a: unknown, b: unknown) => ((a as number) < (b as number) ? -s : (a as number) > (b as number) ? s : 0);
        return all.filter(keep).sort((a, b) => {
            const [x, y] = [key(a), key(b)];
            if (x === null || y === null) return x === y ? cmp(a.id, b.id) : x === null ? 1 : -1;
            return cmp(x, y) || cmp(a.id, b.id);
        }).map((e) => e.id);
    };
    const pages = async (q: EntryPageQuery) => {
        const ids: string[] = [];
        for (let page = 1; ; page++) {
            const r = await lists.page(ws, { ...q, page, pageSize: 70 });
            ids.push(...r.items.map((i) => i.id));
            if (r.items.length < 70) return { ids, total: r.total };
        }
    };

    it("pages through every order and filter exactly once, in order", async () => {
        const cases: [EntryPageQuery, (e: E) => boolean][] = [
            [{}, () => true],
            [{ scope: "content" }, (e) => e.contentTypeId !== types[2]],
            [{ typeIds: [types[0]], statuses: ["PUBLISHED", "DRAFT"] }, (e) => e.contentTypeId === types[0] && ["PUBLISHED", "DRAFT"].includes(e.status)],
            [{ locale: "fr", author: "user-9" }, (e) => e.locale === "fr" && e.authorOverrideId === "user-9"],
            [{ author: "none" }, (e) => !e.authorId && !e.authorOverrideId],
            [{ q: "100%_3" }, (e) => !!title(e)?.includes("100%_3")],
            [{ from: new Date("2026-04-15"), to: new Date("2026-04-18") }, (e) => !!e.scheduledAt && +e.scheduledAt >= Date.UTC(2026, 3, 15) && +e.scheduledAt < Date.UTC(2026, 3, 18)],
            [{ typeIds: ["another-workspace"] }, () => false],
        ];
        for (const [query, keep] of cases)
            for (const sort of Object.keys(KEYS))
                for (const dir of ["asc", "desc"] as const) {
                    const want = expected(keep, sort, dir);
                    expect(await pages({ ...query, sort, dir }), JSON.stringify({ query, sort, dir })).toEqual({ ids: want, total: want.length });
                }
    }, 60_000);

    it("counts the view and names its authors, whatever the filters", async () => {
        const r = await lists.page(ws, { scope: "content", q: "nothing matches", facets: true });
        const view = all.filter((e) => e.contentTypeId !== types[2]);
        expect(r.total).toBe(0);
        expect(r.stats).toMatchObject({ total: view.length, PUBLISHED: view.filter((e) => e.status === "PUBLISHED").length });
        expect(r.authors?.map((a) => a.id).sort()).toEqual(["none", "user-0", "user-1", "user-9"]);
    });

    it("shows a role only the types it may read", async () => {
        const some = new ContentListService(prisma as never, { allowedTypeIds: async () => [types[1]] } as never);
        const r = await some.page(ws, { facets: true }, {} as never);
        expect(r.total).toBe(100);
        expect(r.stats?.total).toBe(100);
    });

    it("runs a bulk job over everything that matches, and nothing made since", async () => {
        const jobs = new Map<string, (j: unknown, h: unknown) => Promise<unknown>>();
        const done: string[] = [];
        const entries = { publish: async (_w: string, id: string) => void done.push(id) };
        new ContentJobHandlers({ register: (k: string, f: never) => void jobs.set(k, f) } as never, entries as never, prisma as never, {} as never, lists).onModuleInit();
        const enqueue = vi.fn(async (..._args: unknown[]) => ({ id: "j" }));
        const controller = new ContentEntriesController({} as never, lists, { enqueue } as never, {} as never);
        const user = { id: "u", workspaceId: ws, role: {} } as never;
        await controller.bulkPublish(user, { query: { scope: "content", status: "DRAFT", q: "baker" } });
        const [, , type, label, payload, total] = enqueue.mock.calls[0] as [string, string, string, string, object, number];
        const want = all.filter((e) => e.contentTypeId !== types[2] && e.status === "DRAFT" && title(e)?.includes("baker")).map((e) => e.id);
        expect([type, label, total]).toEqual(["content.bulkPublish", `Publish ${want.length} items`, want.length]);

        const late = await prisma.contentEntry.create({ data: { workspaceId: ws, contentTypeId: types[0], data: { title: "Plumber late" }, createdAt: new Date(Date.now() + 60_000) } });
        await jobs.get(type)!({ workspaceId: ws, userId: "u", payload, total }, { setTotal: async () => undefined, progress: async () => undefined });
        await prisma.contentEntry.delete({ where: { id: late.id } });
        expect(done.sort()).toEqual(want.sort());
        // A typo must never widen the job to the whole workspace.
        await expect(controller.bulkDelete(user, { query: { types: types[0] } })).rejects.toThrow(/Unknown filter/);
        await expect(controller.bulkDelete(user, { query: { from: "soon" } })).rejects.toThrow(/not a date/);
    });

    it("saves an entry whose body holds a name too long for an index", async () => {
        const long = Array.from({ length: 300 }, () => uniq()).join("");
        const made = await prisma.contentEntry.create({ data: { workspaceId: ws, contentTypeId: types[2], slug: `long-${uniq()}`, data: { a: `/${long}.png`, b: `c${long}`, c: `/files/${"k".repeat(60)}.png` } } });
        const [{ uses }] = await prisma.$queryRaw<{ uses: string[] }[]>`SELECT flowcms_entry_uses("data", "draftData") AS "uses" FROM "ContentEntry" WHERE "id" = ${made.id}`;
        await prisma.contentEntry.delete({ where: { id: made.id } });
        expect(uses).toEqual([`${"k".repeat(60)}.png`]);
    });

    it("finds the next free slug after many that are taken", async () => {
        const slug = `same-${uniq()}`;
        const taken = [slug, ...Array.from({ length: 30 }, (_, i) => `${slug}-${String(i + 1).padStart(2, "0")}`)].filter((_, i) => i !== 28);
        await prisma.contentEntry.createMany({ data: taken.map((t) => ({ workspaceId: ws, contentTypeId: types[2], slug: t, data: {} })) });
        const entries = Object.assign(Object.create(ContentEntriesService.prototype), { prisma }) as ContentEntriesService;
        const first = await entries.slugAvailability(ws, types[2], slug, "en");
        await prisma.contentEntry.create({ data: { workspaceId: ws, contentTypeId: types[2], slug: `${slug}-28`, data: {} } });
        const second = await entries.slugAvailability(ws, types[2], slug, "en");
        await prisma.contentEntry.deleteMany({ where: { workspaceId: ws, slug: { startsWith: slug } } });
        expect([first, second]).toEqual([{ available: false, suggestion: `${slug}-28` }, { available: false, suggestion: `${slug}-31` }]);
    });

    it("public API: links back to thousands of entries come without their bodies, and far too many are refused", async () => {
        const owner = await prisma.contentType.create({ data: { workspaceId: ws, name: "Hub", apiId: `hub${uniq()}`, pluralApiId: "x", schema: { fields: [{ name: "pages", type: "Reference", multiple: true, mappedByField: "hub", referencedTypeId: types[0] }] } } });
        const hub = await prisma.contentEntry.create({ data: { workspaceId: ws, contentTypeId: owner.id, status: "PUBLISHED", slug: "hub", data: { title: "Hub" } } });
        const link = (n: number, from = 0) =>
            prisma.$executeRaw`
                WITH e AS (INSERT INTO "ContentEntry" ("id", "workspaceId", "contentTypeId", "status", "slug", "data", "updatedAt")
                    SELECT 'back' || g, ${ws}, ${types[0]}, 'PUBLISHED', 'back-' || g, '{"title":"Back","body":"text"}', now() FROM generate_series(${from}::int, ${from + n - 1}::int) g RETURNING "id")
                INSERT INTO "EntryRelation" ("id", "workspaceId", "fromId", "fromField", "fromTypeId", "toId") SELECT 'rel' || "id", ${ws}, "id", 'hub', ${types[0]}, ${hub.id} FROM e`;
        const pages = async () => ((await pub.listForType(owner, {})).data[0] as { pages: Record<string, unknown>[] }).pages;
        try {
            await link(2_000);
            expect(await pages()).toHaveLength(2_000);
            expect((await pages())[0].body).toBe("text");
            await link(1, 2_000);
            const many = await pages();
            expect(many).toHaveLength(2_001);
            expect(many[0].slug).toMatch(/^back-/);
            expect(many[0].body).toBeUndefined();
            await link(48_000, 2_001);
            await expect(pages()).rejects.toThrow(/links more than 50,000/);
        } finally {
            await prisma.contentEntry.deleteMany({ where: { workspaceId: ws, id: { startsWith: "back" } } });
        }
    }, 60_000);

    it("public API: walks a collection with a cursor, and finds entries by what they point at", async () => {
        const ct = await prisma.contentType.findUniqueOrThrow({ where: { id: types[0] } });
        const live = all.filter((e) => e.contentTypeId === ct.id && e.status === "PUBLISHED").map((e) => e.id).sort();
        const walked: string[] = [];
        let cursor: string | null = "";
        while (cursor !== null) {
            const r: { data: Record<string, unknown>[]; meta: { nextCursor?: string | null } } = (await pub.listForType(ct, { cursor, limit: 7, fields: ["slug", "updatedAt"] })) as never;
            walked.push(...r.data.map((d) => d.id as string));
            cursor = r.meta.nextCursor ?? null;
        }
        expect(walked).toEqual(live);

        const byOffset: string[] = [];
        for (let offset = 0; offset < live.length; offset += 7) byOffset.push(...(await pub.listForType(ct, { offset, limit: 7, fields: ["slug"] })).data.map((d) => d.id as string));
        expect([...byOffset].sort()).toEqual(live);

        const [a, b] = live;
        await prisma.contentEntry.update({ where: { id: a }, data: { data: { title: "A", service: b, count: 3 } } });
        await prisma.contentEntry.update({ where: { id: live[2] }, data: { data: { title: "C", service: "other", note: `see ${b}`, count: 3 } } });
        const ids = async (filters: Record<string, string>) => (await pub.listForType(ct, { filters })).data.map((d) => d.id);
        expect(await ids({ service: b })).toEqual([a]);
        expect(await ids({ service: b, count: "3", title: "A" })).toEqual([a]);
        expect((await ids({ count: "3" })).sort()).toEqual([a, live[2]].sort());
        expect(await ids({ service: b, title: "nope" })).toEqual([]);
    });
});

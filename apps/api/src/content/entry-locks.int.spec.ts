import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@flowcms/db";
import { poolSize } from "../common/db-gate";
import { ContentEntriesService } from "./content-entries.service";

/** Parallel writes against a live Postgres (gated on RUN_DB_TESTS): no lost keys, no duplicate slugs. */
const RUN = process.env.RUN_DB_TESTS === "1";
const uniq = () => Math.random().toString(36).slice(2, 10);

describe.skipIf(!RUN)("entry write locks (integration)", () => {
    const prisma = new PrismaClient();
    const noop = async () => {};
    const entries = new ContentEntriesService(
        prisma as never,
        { delByPrefix: noop } as never,
        { create: noop, createMany: noop, reviewers: async () => [] } as never,
        { dispatch: noop } as never,
        { dispatch: noop } as never,
        { runBeforeSave: async (_w: string, ctx: { data: Record<string, unknown> }) => ctx.data } as never,
        { syncEntry: noop } as never,
    );
    let workspaceId = "";
    let typeId = "";

    beforeAll(async () => {
        const id = uniq();
        workspaceId = (await prisma.workspace.create({ data: { name: `ws ${id}`, slug: `ws-${id}` } })).id;
        typeId = (await prisma.contentType.create({ data: { workspaceId, name: "Service", apiId: "service", pluralApiId: "services", kind: "COLLECTION", schema: { fields: [] } } })).id;
    });
    afterAll(async () => {
        await prisma.workspace.delete({ where: { id: workspaceId } }).catch(() => undefined);
        await prisma.$disconnect();
    });

    it("two parallel PATCHes of different keys both survive", async () => {
        const e = await entries.create(workspaceId, null, { contentTypeId: typeId, title: "Doc", slug: `doc-${uniq()}` } as never);
        await Promise.all([
            entries.update(workspaceId, e.id, { data: { a: "one" } } as never),
            entries.update(workspaceId, e.id, { data: { b: "two" } } as never),
        ]);
        const row = await prisma.contentEntry.findUniqueOrThrow({ where: { id: e.id } });
        expect(row.data).toMatchObject({ a: "one", b: "two" });
    });

    it("parallel creates with one slug make exactly one entry", async () => {
        const slug = `same-${uniq()}`;
        const out = await Promise.allSettled(Array.from({ length: 5 }, (_, i) => entries.create(workspaceId, null, { contentTypeId: typeId, title: `T${i}`, slug } as never)));
        expect(out.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        expect(await prisma.contentEntry.count({ where: { workspaceId, contentTypeId: typeId, slug } })).toBe(1);
    });

    it("parallel slug changes onto one slug leave one winner", async () => {
        const a = await entries.create(workspaceId, null, { contentTypeId: typeId, title: "A", slug: `a-${uniq()}` } as never);
        const b = await entries.create(workspaceId, null, { contentTypeId: typeId, title: "B", slug: `b-${uniq()}` } as never);
        const target = `target-${uniq()}`;
        const out = await Promise.allSettled([entries.update(workspaceId, a.id, { slug: target } as never), entries.update(workspaceId, b.id, { slug: target } as never)]);
        expect(out.filter((r) => r.status === "fulfilled")).toHaveLength(1);
        expect(await prisma.contentEntry.count({ where: { workspaceId, slug: target } })).toBe(1);
    });

    it("3x the pool of parallel PATCHes on different entries plus 10 on one entry all succeed, no keys lost", async () => {
        const n = poolSize() * 3;
        const many = await Promise.all(Array.from({ length: n }, (_, i) => entries.create(workspaceId, null, { contentTypeId: typeId, title: `P${i}`, slug: `p-${uniq()}-${i}` } as never)));
        const one = await entries.create(workspaceId, null, { contentTypeId: typeId, title: "One", slug: `one-${uniq()}` } as never);
        const t0 = Date.now();
        await Promise.all([
            ...many.map((e, i) => entries.update(workspaceId, e.id, { data: { [`k${i}`]: i } } as never)),
            ...Array.from({ length: 10 }, (_, i) => entries.update(workspaceId, one.id, { data: { [`j${i}`]: i } } as never)),
        ]);
        expect(Date.now() - t0).toBeLessThan(15_000);
        const row = await prisma.contentEntry.findUniqueOrThrow({ where: { id: one.id } });
        for (let i = 0; i < 10; i++) expect((row.data as Record<string, unknown>)[`j${i}`]).toBe(i);
        const first = await prisma.contentEntry.findUniqueOrThrow({ where: { id: many[0].id } });
        expect((first.data as Record<string, unknown>).k0).toBe(0);
    }, 30_000);
});

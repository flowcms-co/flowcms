import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PrismaClient } from "@flowcms/db";
import { ContentEntriesService } from "./content-entries.service";
import { ContentSchedulerService } from "./content-scheduler.service";
import { AuditService } from "../audit/audit.service";
import { requestContext } from "../common/request-context";
const uniq = () => Math.random().toString(36).slice(2, 10);
describe.skipIf(process.env.RUN_DB_TESTS !== "1")("sched", () => {
    const prisma = new PrismaClient();
    const webhooks = { dispatch: async () => {} };
    const audit = new AuditService(prisma as never, { tryAcquire: async () => true } as never, webhooks as never, { send: async () => ({}) } as never);
    const noop = async () => {};
    const entries = new ContentEntriesService(prisma as never, { delByPrefix: noop } as never, { create: noop, createMany: noop, reviewers: async () => [] } as never, webhooks as never, { dispatch: noop } as never, { runBeforeSave: async (_w: string, c: { data: unknown }) => c.data } as never, { syncEntry: noop } as never, undefined, undefined, audit);
    const sched = new ContentSchedulerService(prisma as never, { tryAcquire: async () => true } as never, webhooks as never, { delByPrefix: noop } as never);
    let ws = ""; let typeId = ""; const A = { id: "", name: "Alice Editor" }; const ALL = ["*"];
    const as = <T>(fn: () => Promise<T>) => requestContext.run({ ip: "1.1.1.1", headers: {}, user: { ...A, email: "a@x", role: { name: "Super Admin", permissions: ALL } } } as never, fn);
    beforeAll(async () => {
        const id = uniq();
        ws = (await prisma.workspace.create({ data: { name: id, slug: id } })).id;
        const role = await prisma.role.create({ data: { workspaceId: ws, key: "super_admin", name: "Super Admin", permissions: ALL } });
        A.id = (await prisma.user.create({ data: { email: `${uniq()}@x.test`, name: A.name, passwordHash: "x" } })).id;
        await prisma.membership.create({ data: { userId: A.id, workspaceId: ws, roleId: role.id } });
        typeId = (await prisma.contentType.create({ data: { workspaceId: ws, name: "S", apiId: "service", pluralApiId: "services", kind: "COLLECTION", schema: { fields: [] } } })).id;
    });
    afterAll(async () => { await prisma.workspace.delete({ where: { id: ws } }).catch(() => {}); await prisma.user.deleteMany({ where: { id: A.id } }).catch(() => {}); await prisma.$disconnect(); });
    const log = (id: string) => prisma.auditLog.findMany({ where: { workspaceId: ws, resourceId: id }, orderBy: { createdAt: "asc" } });

    it("a scheduled entry goes live on time and the activity names who scheduled it", async () => {
        const c = await as(() => entries.create(ws, A.id, { contentTypeId: typeId, title: "T1", slug: "t1", data: {} } as never));
        const when = new Date(Date.now() + 3_600_000).toISOString();
        await as(() => entries.update(ws, c.id, { status: "SCHEDULED", scheduledAt: when } as never, A.id, undefined, ALL));
        const later = new Date(Date.now() + 7_200_000).toISOString();
        await as(() => entries.update(ws, c.id, { status: "SCHEDULED", scheduledAt: later } as never, A.id, undefined, ALL));
        // The time arrives: the API refuses past times, so move the stored time into the past.
        const due = new Date(Date.now() - 60_000);
        await prisma.contentEntry.update({ where: { id: c.id }, data: { scheduledAt: due } });
        expect(await sched.publishDue()).toBeGreaterThanOrEqual(1);
        const e = await prisma.contentEntry.findUniqueOrThrow({ where: { id: c.id } });
        expect(e).toMatchObject({ status: "PUBLISHED", scheduledAt: null });
        expect(e.publishedAt).not.toBeNull();
        const rows = await log(c.id);
        const set = rows.find((r) => r.action === "content.schedule")!;
        expect(set).toMatchObject({ actorName: "Alice Editor", userId: A.id });
        expect((set.metadata as { scheduledAt: string }).scheduledAt).toBe(when);
        const re = rows.find((r) => r.action === "content.reschedule")!;
        expect(re).toMatchObject({ actorName: "Alice Editor" });
        expect(re.metadata).toMatchObject({ scheduledAt: later, wasScheduledAt: when });
        const pub = rows.find((r) => r.action === "content.publish")!;
        expect(pub).toMatchObject({ actorName: "Scheduled publish", userId: null });
        expect(pub.metadata).toMatchObject({ onSchedule: true, scheduledBy: "Alice Editor", scheduledById: A.id, scheduledAt: due.toISOString() });
    });

    it("unscheduling is logged with the person and clears the time", async () => {
        const c = await as(() => entries.create(ws, A.id, { contentTypeId: typeId, title: "T3", slug: "t3", data: {} } as never));
        await as(() => entries.update(ws, c.id, { status: "SCHEDULED", scheduledAt: new Date(Date.now() + 3_600_000).toISOString() } as never, A.id, undefined, ALL));
        await as(() => entries.update(ws, c.id, { status: "DRAFT" } as never, A.id, undefined, ALL));
        const e = await prisma.contentEntry.findUniqueOrThrow({ where: { id: c.id } });
        expect(e).toMatchObject({ status: "DRAFT", scheduledAt: null });
        expect((await log(c.id)).find((r) => r.action === "content.unschedule")).toMatchObject({ actorName: "Alice Editor" });
    });

    it("a live entry with pending edits that is scheduled goes live WITH those edits", async () => {
        const c = await as(() => entries.create(ws, A.id, { contentTypeId: typeId, title: "T2", slug: "t2", data: { a: 1 } } as never));
        await as(() => entries.publish(ws, c.id, A.id, ALL));
        await as(() => entries.update(ws, c.id, { data: { a: 2 } } as never, A.id, undefined, ALL));
        await as(() => entries.update(ws, c.id, { status: "SCHEDULED", scheduledAt: new Date(Date.now() + 3_600_000).toISOString() } as never, A.id, undefined, ALL));
        await prisma.contentEntry.update({ where: { id: c.id }, data: { scheduledAt: new Date(Date.now() - 60_000) } });
        await sched.publishDue();
        const e = await prisma.contentEntry.findUniqueOrThrow({ where: { id: c.id } });
        expect(e.status).toBe("PUBLISHED");
        expect(e.data).toMatchObject({ a: 2 });
        expect(e.draftData).toBeNull();
        expect(e.draftApproved).toBe(false);
    });
});

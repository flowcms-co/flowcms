import { describe, expect, it } from "vitest";
import { isFastJob, JobsService } from "./jobs.service";

/* eslint-disable @typescript-eslint/no-explicit-any */
function service() {
    const rows = new Map<string, any>();
    let n = 0;
    const prisma = {
        job: {
            create: async ({ data }: any) => { const j = { id: `j${++n}`, status: "QUEUED", completed: 0, failed: 0, ...data }; rows.set(j.id, j); return j; },
            findUnique: async ({ where }: any) => rows.get(where.id) ?? null,
            update: async ({ where, data }: any) => Object.assign(rows.get(where.id), data),
            updateMany: async () => ({ count: 0 }),
        },
    };
    const svc = new JobsService(prisma as any, { enabled: false, client: null } as any, { emitToUser: () => undefined } as any, { create: async () => undefined } as any);
    return { svc, rows };
}

describe("job lanes", () => {
    it("content jobs use the fast lane, everything else the normal one", () => {
        expect(isFastJob("content.bulkDuplicate")).toBe(true);
        expect(isFastJob("content.bulkPublish")).toBe(true);
        expect(isFastJob("content.fillAltFromAssets")).toBe(false); // whole-site sweep
        expect(isFastJob("content.bulkTidy", 500)).toBe(false); // a big bulk is not quick
        expect(isFastJob("content.bulkTidy", 5)).toBe(true);
        expect(isFastJob("seo.auditPages")).toBe(false);
        expect(isFastJob("assets.bulkProcess")).toBe(false);
    });

    it("a quick content job finishes while 3 slow jobs hold every normal slot", async () => {
        const { svc, rows } = service();
        const release: (() => void)[] = [];
        svc.register("seo.auditPages", () => new Promise<void>((r) => { release.push(r); }));
        svc.register("content.bulkDuplicate", async () => ({ summary: "Duplicated" }));
        for (let i = 0; i < 3; i++) await svc.enqueue("w", "u", "seo.auditPages", "Audit", {});
        await new Promise((r) => setTimeout(r, 10));
        expect(release).toHaveLength(3); // all 3 normal slots are busy
        const job = await svc.enqueue("w", "u", "content.bulkDuplicate", "Duplicate 1 item", { ids: ["x"] }, 1);
        await new Promise((r) => setTimeout(r, 20));
        expect(rows.get(job.id).status).toBe("SUCCEEDED"); // finished with the slow jobs still running
        release.forEach((r) => r());
    });

    it("a content job queued behind a 4th slow job is not stuck either", async () => {
        const { svc, rows } = service();
        const release: (() => void)[] = [];
        svc.register("seo.similarityScan", () => new Promise<void>((r) => { release.push(r); }));
        svc.register("content.bulkPublish", async () => undefined);
        for (let i = 0; i < 5; i++) await svc.enqueue("w", "u", "seo.similarityScan", "Scan", {});
        const job = await svc.enqueue("w", "u", "content.bulkPublish", "Publish", { ids: [] }, 0);
        await new Promise((r) => setTimeout(r, 20));
        expect(rows.get(job.id).status).toBe("SUCCEEDED");
        release.forEach((r) => r());
    });
});

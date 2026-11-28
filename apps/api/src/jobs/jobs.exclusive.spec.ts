import { describe, expect, it } from "vitest";
import { JobsService } from "./jobs.service";

/* eslint-disable @typescript-eslint/no-explicit-any */
function service() {
    const jobs: { id: string; workspaceId: string; type: string; status: string }[] = [];
    const prisma = {
        job: {
            create: async ({ data }: any) => { await new Promise((r) => setImmediate(r)); const j = { id: `j${jobs.length + 1}`, status: "QUEUED", ...data }; jobs.push(j); return j; },
            updateMany: async () => ({ count: 0 }),
            count: async ({ where }: any) => jobs.filter((j) => j.workspaceId === where.workspaceId && where.type.in.includes(j.type) && where.status.in.includes(j.status) && (!where.id?.not || j.id !== where.id.not)).length,
        },
    };
    const svc = new JobsService(prisma as any, { enabled: false, client: null } as any, { emitToUser: () => undefined } as any, {} as any);
    // Keep the in-process runner from starting anything: the jobs stay queued.
    (svc as any).pump = () => undefined;
    return { svc, jobs };
}
const guard = { types: ["seo.auditPages", "seo.auditSweep"] };

describe("enqueueExclusive", () => {
    it("two starts at once give one job", async () => {
        const { svc, jobs } = service();
        const [a, b] = await Promise.all([1, 2].map(() => svc.enqueueExclusive("w", "u", "seo.auditPages", "Audit", {}, 0, {}, guard)));
        expect([a, b].filter(Boolean)).toHaveLength(1);
        expect(jobs).toHaveLength(1);
    });
    it("another workspace is not blocked, and a finished job does not block", async () => {
        const { svc, jobs } = service();
        await svc.enqueueExclusive("w", "u", "seo.auditPages", "Audit", {}, 0, {}, guard);
        expect(await svc.enqueueExclusive("other", "u", "seo.auditPages", "Audit", {}, 0, {}, guard)).not.toBeNull();
        jobs[0].status = "SUCCEEDED";
        expect(await svc.enqueueExclusive("w", "u", "seo.auditPages", "Audit", {}, 0, {}, guard)).not.toBeNull();
    });
    it("a run that finishes does not count itself when it queues the sweep, but another active job blocks it", async () => {
        const { svc, jobs } = service();
        const self = await svc.enqueueExclusive("w", "u", "seo.auditPages", "Audit", {}, 0, {}, guard);
        const sweep = await svc.enqueueExclusive("w", "u", "seo.auditSweep", "Sweep", {}, 0, { low: true }, { ...guard, except: self!.id });
        expect(sweep).not.toBeNull();
        expect(await svc.enqueueExclusive("w", "u", "seo.auditSweep", "Sweep", {}, 0, { low: true }, { ...guard, except: self!.id })).toBeNull(); // a second "changed" run's sweep
        expect(jobs.filter((j) => j.type === "seo.auditSweep")).toHaveLength(1);
    });
});

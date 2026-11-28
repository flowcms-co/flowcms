import { afterEach, describe, expect, it, vi } from "vitest";
import { JobsService } from "./jobs.service";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Row = { id: string; workspaceId: string; userId: string; type: string; label: string; payload: unknown; status: string; updatedAt: Date; total: number; completed: number; failed: number; error?: string };
function service(opts: { queueThrows?: boolean } = {}) {
    const rows: Row[] = [];
    const match = (r: Row, w: any) =>
        (!w.id || r.id === w.id) && (!w.workspaceId || r.workspaceId === w.workspaceId) && (!w.type || w.type.in.includes(r.type)) &&
        (!w.status || (typeof w.status === "string" ? r.status === w.status : w.status.in.includes(r.status))) &&
        (!w.updatedAt?.lt || r.updatedAt < w.updatedAt.lt) && (!w.id?.not || r.id !== w.id.not);
    const prisma = {
        job: {
            create: async ({ data }: any) => { const r = { id: `j${rows.length + 1}`, updatedAt: new Date(), completed: 0, failed: 0, ...data }; rows.push(r); return r; },
            count: async ({ where }: any) => rows.filter((r) => match(r, where) && (!where.id?.not || r.id !== where.id.not)).length,
            updateMany: async ({ where, data }: any) => { const hit = rows.filter((r) => match(r, where)); hit.forEach((r) => Object.assign(r, data, { updatedAt: new Date() })); return { count: hit.length }; },
            findUnique: async ({ where }: any) => rows.find((r) => r.id === where.id) ?? null,
            update: async ({ where, data }: any) => { const r = rows.find((x) => x.id === where.id)!; Object.assign(r, data, { updatedAt: new Date() }); return r; },
        },
    };
    const svc = new JobsService(prisma as any, { enabled: false, client: null } as any, { emitToUser: () => undefined } as any, { create: async () => undefined } as any);
    (svc as any).pump = () => undefined;
    if (opts.queueThrows) (svc as any).queue = { add: async () => { throw new Error("redis down"); } };
    return { svc, rows };
}
const guard = { types: ["seo.auditPages", "seo.auditSweep"] };
const hoursAgo = (h: number) => new Date(Date.now() - h * 3600_000);
afterEach(() => vi.useRealTimers());

describe("active jobs that died", () => {
    it("a row untouched for 3 hours stops blocking the workspace and is marked failed", async () => {
        const { svc, rows } = service();
        await svc.enqueue("w", "u", "seo.auditSweep", "Sweep", {});
        rows[0].updatedAt = hoursAgo(4);
        expect(await svc.hasActive("w", guard.types)).toBe(false);
        expect(rows[0]).toMatchObject({ status: "FAILED" });
        expect(rows[0].error).toMatch(/3 hours/);
        expect(await svc.enqueueExclusive("w", "u", "seo.auditPages", "Audit", {}, 0, {}, guard)).not.toBeNull();
    });
    it("a row touched an hour ago still blocks", async () => {
        const { svc, rows } = service();
        await svc.enqueue("w", "u", "seo.auditSweep", "Sweep", {});
        rows[0].updatedAt = hoursAgo(1);
        expect(await svc.hasActive("w", guard.types)).toBe(true);
        expect(rows[0].status).toBe("QUEUED");
    });
    it("a job that could not be queued is marked failed and the error is rethrown", async () => {
        const { svc, rows } = service({ queueThrows: true });
        await expect(svc.enqueue("w", "u", "seo.auditPages", "Audit", {})).rejects.toThrow("redis down");
        expect(rows[0].status).toBe("FAILED");
        expect(await svc.hasActive("w", guard.types)).toBe(false);
    });
    it("a long quiet stretch of a running sweep keeps its row fresh, so a healthy 2 hour sweep is never reaped", async () => {
        vi.useFakeTimers();
        const { svc, rows } = service();
        const job = await svc.enqueue("w", "u", "seo.auditSweep", "Sweep", {});
        let finish!: () => void;
        svc.register("seo.auditSweep", () => new Promise((r) => (finish = () => r({ summary: "done" }))));
        const running = svc.runJob(job.id);
        await vi.advanceTimersByTimeAsync(1000);
        // Two hours with no progress report at all (a pause, a long wait for the site).
        for (let i = 0; i < 24; i++) await vi.advanceTimersByTimeAsync(5 * 60_000);
        expect(Date.now() - rows[0].updatedAt.getTime()).toBeLessThan(6 * 60_000);
        expect(await svc.hasActive("w", ["seo.auditSweep"])).toBe(true);
        finish();
        await running;
        expect(rows[0].status).toBe("SUCCEEDED");
    });
});

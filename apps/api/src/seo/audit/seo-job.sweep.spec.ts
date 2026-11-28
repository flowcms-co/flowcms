import { describe, expect, it, vi } from "vitest";
import { SeoJobHandlers } from "./seo-job.handlers";

/* eslint-disable @typescript-eslint/no-explicit-any */
function handlers(result: Record<string, unknown>) {
    const enqueue = vi.fn(async () => ({ id: "j2" }));
    const registered = new Map<string, (j: any, h: any) => Promise<any>>();
    const jobs = { enqueueExclusive: enqueue, register: (t: string, fn: any) => registered.set(t, fn) };
    const audit = { auditWorkspace: vi.fn(async () => ({ scanned: 10, checked: 10, unchanged: 0, notChecked: 0, failed: 0, live: true, cancelled: false, ...result })) };
    new SeoJobHandlers(jobs as any, null as any, null as any, null as any, { refreshVitals: vi.fn() } as any, audit as any, null as any, { scan: vi.fn() } as any, null as any).onModuleInit();
    const run = (type: string, payload: unknown) => registered.get(type)!({ workspaceId: "w", userId: "u", payload }, { setTotal: vi.fn(), progress: vi.fn() });
    return { enqueue, audit, run };
}

describe("Re-check every page", () => {
    it("checks by sample, then queues the sweep of every URL at low priority", async () => {
        const { enqueue, audit, run } = handlers({});
        await run("seo.auditPages", { mode: "full" });
        expect((audit.auditWorkspace.mock.calls[0] as unknown[])[2]).toBe("full");
        expect(enqueue).toHaveBeenCalledWith("w", "u", "seo.auditSweep", expect.any(String), { mode: "sweep" }, 0, { low: true }, { types: ["seo.auditPages", "seo.auditSweep"], except: undefined });
    });
    it("a plain run that left pages unverified (mixed type, request limit) queues the sweep too", async () => {
        for (const result of [{ unverified: 40 }, { budgetHit: true }]) {
            const { enqueue, run } = handlers(result);
            await run("seo.auditPages", { mode: "changed" });
            expect(enqueue).toHaveBeenCalledTimes(1);
        }
    });
    it("queues nothing for a plain run, a cancelled run or a workspace with no site URL", async () => {
        for (const [type, payload, result] of [["seo.auditPages", { mode: "changed" }, {}], ["seo.auditPages", { mode: "full" }, { cancelled: true }], ["seo.auditPages", { mode: "full" }, { live: false }], ["seo.auditSweep", { mode: "sweep" }, {}]] as const) {
            const { enqueue, run } = handlers(result);
            await run(type, payload);
            expect(enqueue).not.toHaveBeenCalled();
        }
    });
    it("the sweep job runs the audit in sweep mode", async () => {
        const { audit, run } = handlers({});
        await run("seo.auditSweep", {});
        expect((audit.auditWorkspace.mock.calls[0] as unknown[])[2]).toBe("sweep");
    });
});

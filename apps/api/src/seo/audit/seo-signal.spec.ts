import { describe, expect, it, vi } from "vitest";
import { SeoSignalController } from "./seo-audit.controller";

/* eslint-disable @typescript-eslint/no-explicit-any */
function setup(o: { active: boolean; userId?: string | null; started?: boolean }) {
    const audit = { markChanged: vi.fn(async () => 0), markAllChanged: vi.fn(async () => 0), runState: vi.fn(async () => null) };
    const jobs = { enqueueExclusive: vi.fn(async () => (o.started ? { id: "j" } : null)), hasActive: vi.fn(async () => o.active) };
    const c = new SeoSignalController(audit as any, jobs as any);
    const req = { apiToken: { workspaceId: "w", createdById: o.userId === undefined ? "u" : o.userId } };
    return { audit, jobs, signal: (dto: object) => c.signal(req, dto) };
}

describe("a deploy signal", () => {
    it("with a run or sweep under way records every page as changed", async () => {
        const { audit, signal } = setup({ active: true });
        expect(await signal({ deployed: true })).toMatchObject({ started: false });
        expect(audit.markAllChanged).toHaveBeenCalledWith("w");
    });
    it("with nothing running and no token owner to start a run records nothing", async () => {
        const { audit, signal } = setup({ active: false, userId: null });
        await signal({ deployed: true });
        expect(audit.markAllChanged).not.toHaveBeenCalled();
    });
    it("that starts a run records nothing extra", async () => {
        const { audit, signal } = setup({ active: false, started: true });
        expect(await signal({ deployed: true })).toMatchObject({ started: true });
        expect(audit.markAllChanged).not.toHaveBeenCalled();
    });
    it("with a run active but no token owner still records the deploy", async () => {
        const { audit, signal } = setup({ active: true, userId: null });
        await signal({ deployed: true });
        expect(audit.markAllChanged).toHaveBeenCalled();
    });
});

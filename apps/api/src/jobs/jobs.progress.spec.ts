import { describe, expect, it, vi } from "vitest";
import { JobsService } from "./jobs.service";

describe("a job over very many items", () => {
    it("saves its progress now and then, ends on the real counts, and never sends its input to the browser", async () => {
        const row = { id: "j", workspaceId: "w", userId: "u", type: "t", label: "L", total: 5000, completed: 0, failed: 0, payload: { ids: ["secret-id"] }, status: "QUEUED" };
        const update = vi.fn(async ({ data }: { data: object }) => Object.assign(row, JSON.parse(JSON.stringify(data))) as typeof row);
        const sent: unknown[] = [];
        const prisma = { job: { create: async () => row, findUnique: async () => row, update, updateMany: async () => ({ count: 1 }) } };
        const jobs = new JobsService(prisma as never, { enabled: false } as never, { emitToUser: (_u: string, _e: string, p: unknown) => void sent.push(p) } as never, { create: async () => undefined } as never);
        jobs.register("t", async (_job, h) => {
            for (let i = 1; i <= 5000; i++) await h.progress(i - 1, 1);
        });
        const started = await jobs.enqueue("w", "u", "t", "L", {});
        await expect.poll(() => row.status).toBe("PARTIAL");
        expect(row).toMatchObject({ completed: 4999, failed: 1 });
        expect(update.mock.calls.length).toBeLessThan(20);
        expect(JSON.stringify([started, sent])).not.toContain("secret-id");
    });
});

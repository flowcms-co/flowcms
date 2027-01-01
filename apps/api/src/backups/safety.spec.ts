import { describe, expect, it, vi } from "vitest";
import { AllExceptionsFilter } from "../common/all-exceptions.filter";
import { ContentJobHandlers } from "../content/content-job.handlers";
import { AssetsService } from "../assets/assets.service";

const broken = { beforeBulkDelete: vi.fn().mockRejectedValue(new Error("disk full")) };
const ids = ["a", "b", "c", "d", "e"];

describe("a bulk delete whose safety backup fails", () => {
    it("deletes no entries", async () => {
        const handlers = new Map<string, (j: unknown, h: unknown) => Promise<unknown>>();
        const entries = { remove: vi.fn() };
        new ContentJobHandlers({ register: (k: string, f: never) => void handlers.set(k, f) } as never, entries as never, {} as never, broken as never, {} as never).onModuleInit();
        await expect(handlers.get("content.bulkDelete")!({ workspaceId: "w", payload: { ids } }, {})).rejects.toThrow(/nothing was deleted/);
        expect(entries.remove).not.toHaveBeenCalled();
    });

    it("deletes no files", async () => {
        const trash = vi.fn();
        const self = { backups: broken, trash, prisma: { media: { findMany: async () => ids.map((id) => ({ id })) } } };
        await expect(AssetsService.prototype.removeMany.call(self as never, "w", ids)).rejects.toThrow(/nothing was deleted/);
        expect(trash).not.toHaveBeenCalled();
    });
});

describe("an error after the response has started", () => {
    it("cuts the connection instead of writing an error reply", () => {
        const res = { headersSent: true, destroy: vi.fn(), status: vi.fn() };
        const host = { switchToHttp: () => ({ getResponse: () => res, getRequest: () => ({ method: "GET", originalUrl: "/x" }) }) };
        new AllExceptionsFilter().catch(new Error("aborted"), host as never);
        expect(res.destroy).toHaveBeenCalled();
        expect(res.status).not.toHaveBeenCalled();
    });
});

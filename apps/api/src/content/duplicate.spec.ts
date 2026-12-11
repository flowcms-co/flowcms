import { describe, expect, it } from "vitest";
import { ContentEntriesService } from "./content-entries.service";

/* eslint-disable @typescript-eslint/no-explicit-any */
describe("duplicate slug", () => {
    const pick = ContentEntriesService.nextFreeSlug;
    it("uses -copy when it is free", () => {
        expect(pick("page-copy", [])).toBe("page-copy");
        expect(pick("page-copy", ["page-copyright"])).toBe("page-copy");
    });
    it("then -copy-01, -copy-02", () => {
        expect(pick("page-copy", ["page-copy"])).toBe("page-copy-01");
        expect(pick("page-copy", ["page-copy", "page-copy-01"])).toBe("page-copy-02");
    });
});

describe("duplicate()", () => {
    it("copies in one transaction, with one slug query and no refetch for the log", async () => {
        const calls: string[] = [];
        const src = { id: "s1", workspaceId: "w", contentTypeId: "t", slug: "page", locale: "en", data: { title: "Page" }, draftData: null };
        const tx = {
            $executeRaw: async () => { calls.push("lock"); },
            contentEntry: {
                findMany: async () => { calls.push("slugQuery"); return [{ slug: "page-copy" }]; },
                create: async ({ data }: any) => { calls.push("create"); return { id: "n1", ...data, draftData: null, contentType: { id: "t", name: "T", apiId: "page", schema: {} } }; },
            },
            contentVersion: { create: async () => { calls.push("version"); } },
        };
        const prisma = {
            contentEntry: { findFirst: async () => { calls.push("readSource"); return src; } },
            $transaction: async (fn: any) => { calls.push("tx"); return fn(tx); },
        };
        const logged: any[] = [];
        const svc = new ContentEntriesService(
            prisma as never, {} as never, {} as never, {} as never, {} as never, {} as never,
            { syncEntry: async () => { calls.push("relations"); } } as never,
            undefined, undefined,
            { log: async (e: any) => { logged.push(e); } } as never,
        );
        (svc as any).actorNameFor = async () => "Me";
        (svc as any).shape = (e: any) => e;
        const out: any = await svc.duplicate("w", "u", "s1");
        expect(out.slug).toBe("page-copy-01");
        expect(out.data.title).toBe("Page (Copy)");
        expect(calls.filter((c) => c === "slugQuery")).toHaveLength(1);
        expect(calls.filter((c) => c === "tx")).toHaveLength(1);
        expect(calls.indexOf("create")).toBeGreaterThan(calls.indexOf("tx"));
        expect(calls.indexOf("version")).toBeGreaterThan(calls.indexOf("create"));
        expect(calls.filter((c) => c === "readSource")).toHaveLength(1); // no refetch for the log
        expect(logged[0].slug).toBe("page-copy-01");
        expect(logged[0].versionAfter).toBe(1);
    });
});

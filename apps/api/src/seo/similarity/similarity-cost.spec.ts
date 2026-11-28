import { describe, expect, it, vi } from "vitest";
import { OFF_KEY, SimilarityService } from "./similarity.service";
import { ruleKeyOf, suggestRules } from "./similarity-input";
import { checkPage } from "./similarity-page";

const shingleCalls = vi.hoisted(() => ({ n: 0 }));
vi.mock("@flowcms/shared", async (orig) => {
    const m = await orig<typeof import("@flowcms/shared")>();
    return { ...m, shingles: (...a: Parameters<typeof m.shingles>) => (shingleCalls.n++, m.shingles(...a)) };
});

/* eslint-disable @typescript-eslint/no-explicit-any */
const noSeo = { impressionsByPath: async () => new Map<string, number>() } as any;

describe("rule keys", () => {
    it("a suggested key is the slugified apiId, which the controller accepts", () => {
        expect(ruleKeyOf("cityRoofs_v2")).toBe("cityroofs-v2");
        const t = { id: "t", apiId: "Service_Pages", name: "x", schema: { fields: [] } };
        const es = [1, 2].map((i) => ({ id: `p${i}`, path: `/a/p${i}`, data: {} }));
        const [r] = suggestRules([t], new Map([["t", es]]), new Map());
        expect(r.key).toBe("service-pages");
        expect(r.contentTypeApiId).toBe("Service_Pages");
        expect(r.key).toMatch(/^[a-z0-9-]{1,64}$/);
    });
});

describe("rules(): memoised, and off means off", () => {
    const make = (stored: any[]) => {
        const prisma: any = {
            similarityRule: {
                findMany: vi.fn(async () => stored.slice()),
                count: async () => stored.length,
                deleteMany: async ({ where }: any) => { for (let i = stored.length - 1; i >= 0; i--) if (stored[i].key === where.key) stored.splice(i, 1); },
                create: async ({ data }: any) => void stored.push(data),
                upsert: async ({ create }: any) => void stored.push(create),
            },
            contentType: { findMany: async () => [] },
        };
        return { svc: new SimilarityService(prisma, noSeo), prisma, stored };
    };

    it("reads the stored rules once a minute per workspace, and again after an edit", async () => {
        const { svc, prisma } = make([{ key: "a", contentTypeApiId: "t", groupByField: "", maskFields: [], excludeFields: [], includeDrafts: true }]);
        await svc.rules("w");
        await svc.rules("w");
        expect(prisma.similarityRule.findMany).toHaveBeenCalledTimes(1);
        await svc.deleteRule("w", "zzz");
        await svc.rules("w");
        expect(prisma.similarityRule.findMany).toHaveBeenCalledTimes(2);
    });

    it("deleting the last rule leaves an off marker: no suggestions, and no rules", async () => {
        const { svc, stored } = make([{ key: "a", contentTypeApiId: "t", groupByField: "", maskFields: [], excludeFields: [], includeDrafts: true }]);
        await svc.deleteRule("w", "a");
        expect(stored.map((r) => r.key)).toEqual([OFF_KEY]);
        expect(await svc.rules("w")).toEqual({ rules: [], suggested: false, off: true });
        // Removing the marker brings the suggestions back; saving a rule clears it too.
        await svc.deleteRule("w", OFF_KEY);
        expect(stored).toEqual([]);
    });
});

describe("badge cost", () => {
    it("shingles each sibling once, however many times the open page is checked", () => {
        const page = (id: string, text: string) => ({ id, path: `/p/${id}`, text, maskTerms: [] as string[] });
        const cluster = { key: "k", label: "k", hubId: null, pages: [page("a", "one two three four five six seven eight nine ten eleven twelve"), page("b", "one two three four five six seven eight nine ten eleven twelve"), page("c", "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu")] } as any;
        shingleCalls.n = 0;
        checkPage(cluster, "a", new Map(), page("a", "one two three four five six seven eight nine ten eleven twelve"));
        const first = shingleCalls.n;
        checkPage(cluster, "a", new Map(), page("a", "one two three four five six seven eight nine ten eleven twelve x"));
        checkPage(cluster, "a", new Map(), page("a", "one two three four five six seven eight nine ten eleven twelve y"));
        expect(first).toBe(2);
        expect(shingleCalls.n - first).toBe(0);
    });
});

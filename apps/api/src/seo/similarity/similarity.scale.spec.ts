import { describe, expect, it } from "vitest";
import { SimilarityService } from "./similarity.service";

/* eslint-disable @typescript-eslint/no-explicit-any */
// Slow, so only with SIM_SCALE=1: `SIM_SCALE=1 npx vitest run src/seo/similarity/similarity.scale.spec.ts`
const N = 2000;
// SIM_DENSE=1: worst case, every page shares nearly all its text with every other.
const para = (i: number) => process.env.SIM_DENSE ? `<p>${Array.from({ length: 250 }, (_, w) => `same${w % 120}`).join(" ")} only${i}</p>` : Array.from({ length: 6 }, (_, k) => `<p>${Array.from({ length: 40 }, (_, w) => `w${(k * 7 + (i % 5) * 3 + w) % 90}`).join(" ")} unique${i}x${k} ${Array.from({ length: 20 }, (_, w) => `u${i}_${k}_${w}`).join(" ")}</p>`).join("");
const rows = Array.from({ length: N }, (_, i) => ({ id: `e${i}`, slug: `p${i}`, locale: "en", title: `P${i}`, draftData: null, data: { svc: "S", introText: para(i) } }));
const rule = { key: "k", contentTypeApiId: "t", groupByField: "svc", maskFields: [], excludeFields: [], includeDrafts: true };

describe.skipIf(!process.env.SIM_SCALE)("2,000-page cluster", () => {
    const prisma: any = {
        similarityRule: { findMany: async () => [rule] },
        contentType: { findMany: async () => [{ id: "t1", apiId: "t", pluralApiId: "ts", name: "T", schema: { routePattern: "/{slug}" } }] },
        contentEntry: { findMany: async ({ where }: any) => (where.id ? [] : rows) },
        similarityReport: { create: async () => undefined, findMany: async () => [], deleteMany: async () => undefined },
    };
    const svc = new SimilarityService(prisma, { impressionsByPath: async () => new Map() } as any);

    it("scan and forAudit time", async () => {
        let t = Date.now();
        await svc.scan("w");
        const scan = Date.now() - t;
        t = Date.now();
        const out = await svc.forAudit("w", rows.map((r) => ({ id: r.id, path: `/${r.slug}`, typeId: "t1", data: r.data })));
        const audit = Date.now() - t;
        console.log(`SCALE ${N} pages: scan ${scan} ms, forAudit ${audit} ms`);
        expect(out[0].pages).toHaveLength(N);
    }, 300000);
});

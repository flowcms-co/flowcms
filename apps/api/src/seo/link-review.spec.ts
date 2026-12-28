import { describe, expect, it, vi } from "vitest";
import { SeoService } from "./seo.service";
import { insertLink } from "./link-edit";
import { findLinkOpportunities } from "./link-opportunities";

/* eslint-disable @typescript-eslint/no-explicit-any */
const para = (t: string) => `<p>${t}</p>`;

/** Two published pages. `a` names `b`'s keyword in plain text; the working copy is draft over live. */
function site() {
    const rows: Record<string, { data: any; draftData: any }> = {
        a: { data: { title: "Roof repair", body: para("We also offer gutter cleaning services to all homes.") }, draftData: null },
        b: { data: { title: "Gutter cleaning services", focusKeyword: "gutter cleaning services", body: para("Gutters.") }, draftData: null },
    };
    const paths: Record<string, string> = { a: "/roof-repair", b: "/gutters" };
    const sitePages = {
        siteUrl: async () => null,
        pages: async (_w: string, ids?: string[], working = false) =>
            Object.keys(rows).filter((id) => !ids || ids.includes(id)).map((id) => ({ id, path: paths[id], title: rows[id].data.title, data: working ? rows[id].draftData ?? rows[id].data : rows[id].data })),
    };
    const entries = { update: vi.fn(async (_w: string, id: string, dto: any) => { rows[id].draftData = { ...(rows[id].draftData ?? rows[id].data), ...dto.data }; }) };
    const prisma = { contentEntry: { findFirst: async ({ where }: any) => rows[where.id] } };
    const store = new Map<string, unknown>();
    const cache = {
        wrap: async (k: string, _t: number, fn: () => Promise<unknown>) => { if (!store.has(k)) store.set(k, JSON.parse(JSON.stringify(await fn()))); return store.get(k); },
        delByPrefix: async (p: string) => { for (const k of [...store.keys()]) if (k.startsWith(p)) store.delete(k); },
    };
    const seo = new SeoService(prisma as any, null as any, null as any, entries as any, cache as any, sitePages as any);
    (seo as any).impressionsByPath = async () => new Map();
    (seo as any).crawl = async () => null;
    return { seo, rows, entries, cache };
}
const has = (r: any) => r.opportunities.some((o: any) => o.sourceId === "a" && o.targetId === "b" && o.anchor);

describe("applied links come off the list (finding 1)", () => {
    it("apply, rescan: the pair is gone; apply twice: one link", async () => {
        const { seo, rows, entries } = site();
        expect(has(await seo.internalLinks("w"))).toBe(true);
        const first = await seo.applyInternalLinks("w", "u", { sourceId: "a", links: [{ targetId: "b", anchor: "gutter cleaning services" }] });
        expect(first.applied).toBe(1);
        expect(has(await seo.internalLinks("w"))).toBe(false);
        const second = await seo.applyInternalLinks("w", "u", { sourceId: "a", links: [{ targetId: "b", anchor: "gutter cleaning services" }] });
        expect(second).toMatchObject({ applied: 0, alreadyLinked: ["b"], failed: [] });
        expect(entries.update).toHaveBeenCalledTimes(1);
        expect((rows.a.draftData.body.match(/<a /g) ?? []).length).toBe(1);
    });

    it("passes the caller's role and permissions to the entry update (finding 11)", async () => {
        const { seo, entries } = site();
        await seo.applyInternalLinks("w", "u", { sourceId: "a", links: [{ targetId: "b", anchor: "gutter cleaning services" }] }, { role: { lockSeoMeta: true }, permissions: ["content.update"] });
        expect(entries.update.mock.calls[0].slice(4, 6)).toEqual([{ lockSeoMeta: true }, ["content.update"]]);
    });

    it("the finder result is cached and a dismiss drops the cache (finding 3)", async () => {
        const { seo, cache } = site();
        const pagesSpy = vi.spyOn((seo as any).sitePages, "pages");
        await seo.internalLinks("w");
        await seo.internalLinks("w");
        expect(pagesSpy).toHaveBeenCalledTimes(1);
        const del = vi.spyOn(cache, "delByPrefix");
        (seo as any).prisma.$transaction = async (fn: any) => fn({ $queryRaw: async () => [{ linkAssistConfig: null }], workspace: { update: async () => undefined } });
        await seo.dismissLink("w", "a", "b");
        expect(del).toHaveBeenCalledWith("seo:links:w:");
        expect(await seo.internalLinksCount("w")).toMatchObject({ withPhrase: 1 });
    });
});

describe("settings writes hold a row lock (finding 12)", () => {
    it("reads under FOR UPDATE and writes in the same transaction", async () => {
        const calls: string[] = [];
        const prisma = {
            $transaction: async (fn: any) => fn({
                $queryRaw: async (s: TemplateStringsArray) => { calls.push(s.join("?")); return [{ linkAssistConfig: { dismissed: ["x>y"] } }]; },
                workspace: { update: async ({ data }: any) => { calls.push(`write ${data.linkAssistConfig.dismissed.join(",")}`); } },
            }),
        };
        const seo = new SeoService(prisma as any, null as any, null as any, null as any, { delByPrefix: async () => undefined } as any, null as any);
        await seo.dismissLink("w", "a", "b");
        expect(calls[0]).toMatch(/FOR UPDATE/);
        expect(calls[1]).toBe("write x>y,a>b");
    });
});

describe("what a link may touch (finding 7)", () => {
    it("never links inside headings, buttons, scripts or styles", () => {
        for (const html of ["<h2>gutter cleaning services</h2>", "<button>gutter cleaning services</button>", "<script>var a = 'gutter cleaning services'</script>", "<style>/* gutter cleaning services */</style>"]) {
            expect(insertLink(html, "gutter cleaning services", "/g").ok).toBe(false);
        }
        const r = insertLink("<h2>gutter cleaning services</h2><p>gutter cleaning services</p>", "gutter cleaning services", "/g");
        expect(r.html).toBe('<h2>gutter cleaning services</h2><p><a href="/g">gutter cleaning services</a></p>');
    });

    it("escapes the href so a quote cannot break out of the attribute", () => {
        const r = insertLink("<p>our gutter work</p>", "gutter work", '/x" onmouseover="alert(1)');
        expect(r.html).toContain('href="/x&quot; onmouseover=&quot;alert(1)"');
        expect(r.html).not.toContain('" onmouseover');
    });

    it("matches words with accents at the edge", () => {
        expect(insertLink("<p>Mehr über Über uns hier</p>", "Über uns", "/u").html).toBe('<p>Mehr über <a href="/u">Über uns</a> hier</p>');
        expect(insertLink("<p>Superüber uns</p>", "über uns", "/u").ok).toBe(false);
    });

    it("the finder does not read heading, button or script text", async () => {
        const pages = [
            { id: "a", path: "/a", title: "A", data: { title: "A", body: "<h2>gutter cleaning services</h2><button>gutter cleaning services</button><script>gutter cleaning services</script>" } },
            { id: "b", path: "/b", title: "Gutter cleaning services", data: { title: "Gutter cleaning services", body: "<p>x</p>" } },
        ];
        expect((await findLinkOpportunities(pages)).opportunities.filter((o) => o.anchor)).toEqual([]);
    });
});

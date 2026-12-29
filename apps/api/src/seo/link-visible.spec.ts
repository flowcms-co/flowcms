import { describe, expect, it, vi } from "vitest";
import { findLinkOpportunities } from "./link-opportunities";
import { insertLink, linkMany, linkSpec } from "./link-edit";
import { SeoService } from "./seo.service";

/* eslint-disable @typescript-eslint/no-explicit-any */
// Made-up field names on purpose: only field types and content rules may decide.
const schema = {
    fields: [
        { name: "Top Strip", type: "Component", fields: [{ name: "strapline", type: "Rich text" }, { name: "kicker", type: "Text" }] },
        { name: "blocks", type: "Component", repeatable: true, fields: [{ name: "copy", type: "Rich text" }] },
        { name: "zone", type: "DynamicZone" },
        { name: "boldOnly", type: "Rich text" },
    ],
    contentRules: { fields: { "Top Strip.strapline": { noLinks: true }, "blocks[].copy": { noLinks: { value: "listItem" } }, boldOnly: { allow: ["paragraph", "bold"] } } },
};
const components = { note: [{ name: "label", type: "Text" }, { name: "story", type: "Rich text" }] };
const spec = linkSpec(schema, components)!;
const P = "<p>Ask about gutter cleaning today.</p>";
const link = { anchor: "gutter cleaning", url: "/gutters" };
const data = (extra: Record<string, unknown>) => ({ title: "Source", ...extra });

describe("links are only offered and added where they show", () => {
    const hiddenSpots = {
        "a rich text box whose rules refuse links": data({ topStrip: { strapline: P } }),
        "a box whose allow list leaves out links": data({ boldOnly: P }),
        "a plain text field that holds HTML": data({ topStrip: { kicker: P } }),
        "a plain text field inside a zone section": data({ zone: [{ __component: "note", label: P }] }),
        "a list item where rules refuse list links": data({ blocks: [{ copy: "<ul><li>gutter cleaning<ul><li>more</li></ul> and gutter cleaning</li></ul>" }] }),
    };

    it.each(Object.entries(hiddenSpots))("skips %s", async (_name, d) => {
        expect(linkMany(d, [link], spec).applied).toEqual([]);
        const found = await findLinkOpportunities([
            { id: "s", path: "/s", title: "Source", data: d, linkSpec: spec },
            { id: "t", path: "/gutters", title: "Gutter cleaning", data: { title: "Gutter cleaning" } },
        ]);
        expect(found.opportunities.filter((o) => o.anchor)).toEqual([]);
    });

    it("links the body when the banner names the phrase first", () => {
        const r = linkMany(data({ topStrip: { strapline: P }, blocks: [{ copy: P }] }), [link], spec);
        expect(Object.keys(r.changes)).toEqual(["blocks"]);
    });

    it("links the paragraph, not the list above it, and still links a zone's rich text", () => {
        expect(insertLink(`<ul><li>gutter cleaning</li></ul>${P}`, link.anchor, link.url, true).html).toBe('<ul><li>gutter cleaning</li></ul><p>Ask about <a href="/gutters">gutter cleaning</a> today.</p>');
        expect(linkMany(data({ zone: [{ __component: "note", story: P }] }), [link], spec).applied).toHaveLength(1);
    });

    it("apply reads the source page's type", async () => {
        const update = vi.fn(async () => undefined);
        const prisma = { contentEntry: { findFirst: async () => ({ data: data({ topStrip: { strapline: P } }), draftData: null, status: "PUBLISHED", contentType: { schema } }) } };
        const seo = new SeoService(prisma as any, null as any, null as any, { update, componentMap: async () => components } as any, { delByPrefix: async () => undefined } as any, { pages: async () => [{ id: "t", path: "/gutters" }], siteUrl: async () => null } as any);
        await expect(seo.applyInternalLink("w", "u", { sourceId: "s", targetId: "t", anchor: "gutter cleaning" })).rejects.toThrow("Couldn't find that phrase");
        expect(update).not.toHaveBeenCalled();
    });
});

describe("rules for particular items of a list", () => {
    const listSchema = (index: unknown, rules: Record<string, unknown> = { noLinks: true }) => ({
        fields: [{ name: "steps", type: "Component", repeatable: true, fields: [{ name: "copy", type: "Rich text" }] }],
        contentRules: { fields: { steps: { itemRules: [{ index, rules: { copy: rules } }] } } },
    });
    const steps = [{ copy: P }, { copy: P }, { copy: P }];
    const linkedItem = (schema: unknown, list: unknown = steps) => {
        const r = linkMany({ steps: list }, [link], linkSpec(schema));
        const out = r.changes.steps as { copy: string }[] | { copy: string } | undefined;
        return out === undefined ? -1 : [out].flat().findIndex((x) => x.copy.includes("<a "));
    };

    it.each([["first", 1], [1, 1], ["last", 0], ["notLast", 2], [2, 0], ["all", -1]])("item %s refuses links, so item index %s gets it", (index, expected) => {
        expect(linkedItem(listSchema(index))).toBe(expected);
    });

    it("covers a single block, the long rule form and list-only refusals", () => {
        expect(linkedItem(listSchema("first"), { copy: P })).toBe(-1);
        expect(linkedItem({ ...listSchema("all"), contentRules: { fields: { steps: { itemRules: { value: [{ index: "all", rules: { copy: { plainText: true } } }] } } } } })).toBe(-1);
        expect(linkedItem(listSchema("all", { noLinks: "listItem" }), [{ copy: "<ul><li>gutter cleaning</li></ul>" }])).toBe(-1);
        expect(linkedItem(listSchema("all", { noLinks: "listItem" }))).toBe(0);
    });
});

describe("the same target sent twice", () => {
    const make = (body: string) => {
        const prisma = { contentEntry: { findFirst: async () => ({ data: { body }, draftData: null, status: "PUBLISHED" }) } };
        return new SeoService(prisma as any, null as any, null as any, { update: async () => undefined } as any, { delByPrefix: async () => undefined } as any, { pages: async () => [{ id: "t", path: "/gutters" }], siteUrl: async () => null } as any);
    };
    const send = (body: string, ...anchors: string[]) => make(body).applyInternalLinks("w", "u", { sourceId: "s", links: anchors.map((anchor) => ({ targetId: "t", anchor })) });

    it("is added once and is not called already linked", async () => {
        expect(await send(P, "gutter cleaning", "gutter cleaning")).toMatchObject({ applied: 1, alreadyLinked: [], failed: [] });
    });

    it("tries the second phrase when the first is gone", async () => {
        expect(await send(P, "not here", "gutter cleaning")).toMatchObject({ applied: 1, alreadyLinked: [], failed: [] });
    });

    it("is named once when the page already links to it", async () => {
        expect(await send('<p><a href="/gutters">x</a></p>', "gutter cleaning", "gutter cleaning")).toMatchObject({ applied: 0, alreadyLinked: ["t"], failed: [] });
    });
});

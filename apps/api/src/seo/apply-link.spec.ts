import { describe, expect, it } from "vitest";
import { BadRequestException } from "@nestjs/common";
import { SeoService } from "./seo.service";

/* eslint-disable @typescript-eslint/no-explicit-any */
// Synthetic fixture: a live city-style page built from sections, faqs and intro text
// (no body), with a pending draft that differs from the live data.
const LIVE = {
    title: "Roof repair in Exampleton",
    introText: "<p>Live intro about roofing.</p>",
    sections: [{ __component: "hero", heading: "Live hero", text: "Live hero text" }],
    faqs: [{ question: "Q1", answer: "<p>Live answer.</p>" }],
};
const DRAFT = {
    title: "Roof repair in Exampleton",
    introText: "<p>Draft intro about roofing, edited.</p>",
    sections: [
        { __component: "hero", heading: "Draft hero", text: "Draft hero text" },
        { __component: "body-block", content: "<p>We handle gutter cleaning and storm damage work for local homes.</p>" },
        { __component: "body-block", content: "<p>Our crew also does chimney flashing, skylight sealing, soffit repair and ridge vent installs.</p>" },
    ],
    faqs: [{ question: "Q1", answer: "<p>Draft answer about attic insulation.</p>" }],
};
const PATHS: Record<string, string> = {
    t1: "/gutters/exampleton", t2: "/storm/exampleton", t3: "/chimney/exampleton", t4: "/skylights/exampleton", t5: "/insulation/exampleton",
};

const cacheStub = { wrap: async (_k: string, _t: number, fn: () => unknown) => fn(), delByPrefix: async () => undefined };

function make() {
    const row: any = { data: structuredClone(LIVE), draftData: structuredClone(DRAFT) };
    const liveBefore = JSON.stringify(row.data);
    const prisma = { contentEntry: { findFirst: async () => ({ data: row.data, draftData: row.draftData }) } };
    // Mirrors ContentEntriesService.update for a published entry: shallow merge into the draft.
    const saves: any[] = [];
    const entries = { update: async (_w: string, _id: string, dto: any) => { saves.push(dto); row.draftData = { ...(row.draftData ?? row.data), ...dto.data }; } };
    const sitePages = { pages: async (_w: string, ids: string[]) => ids.filter((i) => PATHS[i]).map((i) => ({ id: i, path: PATHS[i] })), siteUrl: async () => null };
    const seo = new SeoService(prisma as any, null as any, null as any, entries as any, cacheStub as any, sitePages as any);
    return { seo, row, liveBefore, saves };
}
const apply = (seo: SeoService, targetId: string, anchor: string) => seo.applyInternalLink("w", "u", { sourceId: "s", targetId, anchor });

describe("applyInternalLink", () => {
    it("links in the right draft section with the routed path, keeps draft edits, leaves data alone", async () => {
        const { seo, row, liveBefore } = make();
        const r = await apply(seo, "t1", "gutter cleaning");
        expect(r).toEqual({ ok: true, url: "/gutters/exampleton", alreadyLinked: false });
        expect(row.draftData.sections[1].content).toContain('<a href="/gutters/exampleton">gutter cleaning</a>');
        expect(row.draftData.sections[2]).toEqual(DRAFT.sections[2]);
        expect(row.draftData.sections[0]).toEqual(DRAFT.sections[0]);
        expect(row.draftData.introText).toBe(DRAFT.introText);
        expect(row.draftData.faqs).toEqual(DRAFT.faqs);
        expect(JSON.stringify(row.data)).toBe(liveBefore);
    });

    it("saves a draft only: no status change reaches the entry update", async () => {
        const { seo, saves } = make();
        await apply(seo, "t1", "gutter cleaning");
        expect(saves).toHaveLength(1);
        expect(Object.keys(saves[0])).toEqual(["data"]);
    });

    it("finds a phrase in a faq answer and in intro text", async () => {
        const { seo, row } = make();
        await apply(seo, "t5", "attic insulation");
        expect(row.draftData.faqs[0].answer).toContain('<a href="/insulation/exampleton">attic insulation</a>');
        await apply(seo, "t2", "roofing");
        expect(row.draftData.introText).toContain('<a href="/storm/exampleton">roofing</a>');
        expect(row.draftData.sections).toEqual(DRAFT.sections);
    });

    it("keeps all 5 links when 5 are applied to one page", async () => {
        const { seo, row } = make();
        await apply(seo, "t1", "gutter cleaning");
        await apply(seo, "t2", "storm damage");
        await apply(seo, "t3", "chimney flashing");
        await apply(seo, "t4", "skylight sealing");
        await apply(seo, "t5", "attic insulation");
        const all = JSON.stringify(row.draftData);
        for (const p of Object.values(PATHS)) expect(all).toContain(`href=\\"${p}\\"`);
        expect(row.draftData.introText).toBe(DRAFT.introText);
    });

    it("applies 5 links to one page in ONE draft save, keeps all 5, writes draftData only", async () => {
        const { seo, row, liveBefore, saves } = make();
        const r = await seo.applyInternalLinks("w", "u", {
            sourceId: "s",
            links: [["t1", "gutter cleaning"], ["t2", "storm damage"], ["t3", "chimney flashing"], ["t4", "skylight sealing"], ["t5", "attic insulation"]].map(([targetId, anchor]) => ({ targetId, anchor })),
        });
        expect(saves).toHaveLength(1);
        expect(r).toMatchObject({ ok: true, applied: 5, failed: [] });
        const all = JSON.stringify(row.draftData);
        for (const p of Object.values(PATHS)) expect(all).toContain(`href=\\"${p}\\"`);
        expect(Object.keys(saves[0].data).sort()).toEqual(["faqs", "sections"]);
        expect(JSON.stringify(row.data)).toBe(liveBefore);
    });

    it("applies the links it can and reports the rest, still in one save", async () => {
        const { seo, saves } = make();
        const r = await seo.applyInternalLinks("w", "u", { sourceId: "s", links: [{ targetId: "t1", anchor: "gutter cleaning" }, { targetId: "t2", anchor: "nowhere to be seen" }, { targetId: "nope", anchor: "storm damage" }] });
        expect(saves).toHaveLength(1);
        expect(r.applied).toBe(1);
        expect(r.failed).toEqual([{ targetId: "nope", anchor: "storm damage" }, { targetId: "t2", anchor: "nowhere to be seen" }]);
    });

    it("keeps the old error when the phrase is not found", async () => {
        const { seo } = make();
        await expect(apply(seo, "t1", "nowhere to be seen")).rejects.toThrow(new BadRequestException("Couldn't find that phrase to link (the content may have changed)."));
        await expect(apply(seo, "nope", "gutter cleaning")).rejects.toThrow("Target page not found.");
    });

    it("never edits plain-text fields, even when they come first", async () => {
        const { seo, row } = make();
        row.draftData = {
            title: "T",
            sections: [{ __component: "b", heading: "Water damage restoration tips", content: "<p>Call for water damage restoration today.</p>" }],
            faqs: [{ question: "What does water damage restoration cost?", answer: "<p>water damage restoration costs vary</p>" }],
        };
        await apply(seo, "t1", "water damage restoration");
        expect(row.draftData.sections[0].heading).toBe("Water damage restoration tips");
        expect(row.draftData.sections[0].content).toContain('<a href="/gutters/exampleton">water damage restoration</a>');
        expect(row.draftData.faqs[0].question).toBe("What does water damage restoration cost?");
        expect(row.draftData.faqs[0].answer).toBe("<p>water damage restoration costs vary</p>");
    });

    it("rejects a phrase that exists only in a plain heading", async () => {
        const { seo, row } = make();
        row.draftData = { title: "T", sections: [{ heading: "Water damage restoration tips", content: "<p>Nothing here.</p>" }] };
        await expect(apply(seo, "t1", "water damage restoration")).rejects.toThrow("Couldn't find that phrase to link");
    });
});

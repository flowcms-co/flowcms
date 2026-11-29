import { describe, expect, it } from "vitest";
import { detectMeta, detectOnPage, hasKeyword } from "./audit-engine";
import { renderFinding } from "./audit-engine";
import { buildIssues, type PageRow } from "./audit-issues";

const codes = (p: Parameters<typeof detectMeta>[0]) => detectMeta(p).map((f) => f.code);

describe("meta length counts decoded text", () => {
    const stored = "A musty smell that won&#x27;t clear or a patch that returns after cleaning? For mold remediation in Gainesville, FL and Suburban Heights, we connect you to a pro.";
    it("measures 157, not 162, so the description is not too long", () => {
        expect(stored.length).toBe(162);
        expect(codes({ metaTitle: "A title long enough to pass the short check", metaDescription: stored })).not.toContain("META_DESC_LONG");
    });
    it("still flags a description that is long once decoded, with the decoded length and text", () => {
        const f = detectMeta({ metaTitle: "A title long enough to pass the short check", metaDescription: `it&#39;s ${"a".repeat(160)}` }).find((x) => x.code === "META_DESC_LONG")!;
        expect(f.values).toMatchObject({ len: 165 });
        expect(String(f.values!.cur).startsWith("it's ")).toBe(true);
    });
    it("applies to titles too", () => {
        expect(codes({ metaTitle: `${"a".repeat(30)}&amp;&amp;&amp;&amp;&amp;&amp;&amp;&amp;&amp;&amp;` })).not.toContain("META_TITLE_LONG");
        expect(codes({ metaTitle: "Tom&#x27;s&nbsp;tips" })).toContain("META_TITLE_SHORT");
    });
});

describe("title keyword match", () => {
    const hit: [string, string][] = [
        ["Water Damage Restoration in Baltimore, MD", "water damage restoration Baltimore MD"],
        ["Sterling Heights, MI Water Damage Restoration | NearbyPros", "Water Damage Restoration in Sterling Heights, MI"],
        ["Flood Damage Restoration and Cleanup Costs", "flood damage restoration cost"],
        ["How Much Does Appliance Repair Cost?", "appliance repair costs"],
        ["What to Do If Your Basement Floods", "basement flooded"],
    ];
    it.each(hit)("%s matches %s", (title, kw) => {
        expect(hasKeyword(title, kw)).toBe(true);
        expect(codes({ metaTitle: title, focusKeyword: kw })).not.toContain("META_TITLE_NO_KEYWORD");
    });
    it("still flags a title missing a keyword word", () => {
        const t = "Water Damage Repair Before Insurance Approval?";
        expect(codes({ metaTitle: t, focusKeyword: "start water damage restoration" })).toContain("META_TITLE_NO_KEYWORD");
    });
    it("joins speed and speeds", () => {
        expect(hasKeyword("Speeds up drying", "speed drying")).toBe(true);
        expect(hasKeyword("Speed up drying", "speeds drying")).toBe(true);
    });
    it("reads entities and ignores a keyword of only stopwords", () => {
        expect(hasKeyword("Don&#x27;t Wait: Mold Removal", "dont wait mold removal")).toBe(true);
        expect(hasKeyword("Anything", "near me")).toBe(true);
    });
});

describe("readability is a suggestion", () => {
    const hard = `${"Notwithstanding considerable administrative complications associated with comprehensive restoration methodologies, organizations experience substantial difficulties. ".repeat(4)}`;
    it("is detected, rendered in plain words, and kept out of totals and quick wins", () => {
        const f = detectOnPage({ bodyText: hard, wordCount: 400 }).find((x) => x.code === "READABILITY_HARD")!;
        expect(f).toBeTruthy();
        const r = renderFinding(f)!;
        expect(r.explanation).toBe("Suggestion: some sentences are long. Shorter sentences are easier to read.");
        const row = (findings: ReturnType<typeof renderFinding>[]): PageRow => ({ entryId: "a", url: "/a", title: "A", findings: findings as never });
        const without = buildIssues([row([])], [], 70);
        const withIt = buildIssues([row([r])], [], 70);
        expect(withIt.counts).toEqual(without.counts);
        expect(withIt.score).toBe(without.score);
        expect(withIt.groups).toEqual([]);
        expect(withIt.categories).toEqual([]);
        expect(withIt.quickWins).toEqual([]);
        expect(withIt.suggestions.map((g) => g.key)).toEqual(["READABILITY_HARD"]);
        expect(without.suggestions).toEqual([]);
    });
});

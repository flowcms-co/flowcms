import { describe, expect, it, vi } from "vitest";
import { LinkDigestService } from "./link-digest.service";
import { fixtureDigestHtml, linkDigestVars, renderLinkDigest, FIXTURE_ROWS } from "./link-digest";
import { findLinkOpportunities } from "./link-opportunities";
import { dismissKey, parseLinkSettings, withDismissed } from "./link-settings";
import { DEFAULT_TEMPLATES } from "../mail/email-templates";
import { SITE } from "./link-fixture";

/* eslint-disable @typescript-eslint/no-explicit-any */
const WEEK = 7 * 86400_000;
const NOW = Date.parse("2026-11-30T09:00:00Z");

function make(opts: { cfg?: any; opps?: any[]; acquired?: boolean; connected?: boolean; sent?: boolean; prefs?: Record<string, any> } = {}) {
    const members = [
        { userId: "u1", role: { key: "super_admin" }, user: { email: "a@x.com", name: "A", isActive: true, notificationPrefs: opts.prefs?.u1 ?? {} } },
        { userId: "u2", role: { key: "admin" }, user: { email: "b@x.com", name: "B", isActive: true } },
        { userId: "u3", role: { key: "search_strategist" }, user: { email: "c@x.com", name: "C", isActive: true } },
        { userId: "u4", role: { key: "editor" }, user: { email: "d@x.com", name: "D", isActive: true } },
        { userId: "u5", role: { key: "viewer" }, user: { email: "e@x.com", name: "E", isActive: true } },
    ];
    const prisma = { workspace: { findMany: async () => [{ id: "w", linkAssistConfig: opts.cfg ?? null }] }, membership: { findMany: async () => members } };
    const seo = { internalLinks: vi.fn(async () => ({ opportunities: opts.opps ?? FIXTURE_ROWS })), markDigestRun: vi.fn(async () => ({})), linkSettings: vi.fn(async () => parseLinkSettings(opts.cfg)) };
    const mail = { sendTemplate: vi.fn(async () => ({ sent: opts.sent ?? true })), status: vi.fn(async () => ({ connected: opts.connected ?? true })) };
    const notifications = { createMany: vi.fn(async () => ({ count: 0 })) };
    const redis = { tryAcquire: vi.fn(async () => opts.acquired ?? true) };
    const svc = new LinkDigestService(prisma as any, seo as any, { siteUrl: async () => "https://example.com" } as any, mail as any, notifications as any, redis as any, { has: async () => true } as any);
    return { svc, seo, mail, notifications, redis };
}

describe("weekly link digest", () => {
    it("mails and notifies exactly super_admin, admin and search_strategist, with no generic alert email", async () => {
        const { svc, mail, notifications } = make();
        expect(await svc.run(NOW)).toEqual({ sent: 1 });
        expect(mail.sendTemplate.mock.calls.map((c: any[]) => [c[1], c[2]])).toEqual([["link_opportunities", "a@x.com"], ["link_opportunities", "b@x.com"], ["link_opportunities", "c@x.com"]]);
        const [ws, ids, n, opts] = notifications.createMany.mock.calls[0] as any[];
        expect(ws).toBe("w");
        expect(ids).toEqual(["u1", "u2", "u3"]);
        expect(n).toMatchObject({ type: "seo.link_opportunities", title: "7 internal link opportunities to review", href: "/seo/internal-links?from=digest" });
        expect(opts).toEqual({ email: false });
    });

    it("sends nothing at 0 opportunities", async () => {
        const { svc, mail, notifications } = make({ opps: [] });
        expect(await svc.run(NOW)).toEqual({ sent: 0 });
        expect(mail.sendTemplate).not.toHaveBeenCalled();
        expect(notifications.createMany).not.toHaveBeenCalled();
    });

    it("stamps the week only after a mail really went out", async () => {
        const ok = make();
        await ok.svc.run(NOW);
        expect(ok.seo.markDigestRun).toHaveBeenCalledWith("w", new Date(NOW).toISOString());
        const failed = make({ sent: false });
        expect(await failed.svc.run(NOW)).toEqual({ sent: 0 });
        expect(failed.seo.markDigestRun).not.toHaveBeenCalled();
        expect(failed.notifications.createMany).not.toHaveBeenCalled();
    });

    it("with no mail provider it skips without using up the week", async () => {
        const { svc, seo, mail } = make({ connected: false });
        expect(await svc.run(NOW)).toEqual({ sent: 0 });
        expect(seo.internalLinks).not.toHaveBeenCalled();
        expect(mail.sendTemplate).not.toHaveBeenCalled();
        expect(seo.markDigestRun).not.toHaveBeenCalled();
    });

    it("runs on Mondays from 09:00 UTC only, with the cached crawl only", async () => {
        const mondayEarly = Date.parse("2026-11-30T08:59:00Z");
        const tuesday = Date.parse("2026-12-01T10:00:00Z");
        expect(await make().svc.run(mondayEarly)).toEqual({ sent: 0 });
        expect(await make().svc.run(tuesday)).toEqual({ sent: 0 });
        const m = make();
        await m.svc.run(NOW);
        expect(m.seo.internalLinks).toHaveBeenCalledWith("w", true, true);
    });

    it("skips a member who turned the weekly SEO digest off, but still notifies them in the app", async () => {
        const { svc, mail, notifications } = make({ prefs: { u1: { n4: false } } });
        await svc.run(NOW);
        expect(mail.sendTemplate.mock.calls.map((c: any[]) => c[2])).toEqual(["b@x.com", "c@x.com"]);
        expect((notifications.createMany.mock.calls[0] as any[])[1]).toEqual(["u1", "u2", "u3"]);
    });

    it("puts rows with a phrase before add-by-hand rows", () => {
        const six = linkDigestVars([{ ...FIXTURE_ROWS[0], anchor: "", sourceTitle: "ByHand" }, ...FIXTURE_ROWS.slice(1, 4)], null).rows;
        expect(six.indexOf("ByHand")).toBeGreaterThan(six.indexOf("Roof repair"));
    });

    it("does not send twice in the same week, and sends again after it", async () => {
        const recent = new Date(NOW - 3 * 86400_000).toISOString();
        expect(await make({ cfg: { lastSentAt: recent } }).svc.run(NOW)).toEqual({ sent: 0 });
        const old = new Date(NOW - WEEK - 1000).toISOString();
        expect(await make({ cfg: { lastSentAt: old } }).svc.run(NOW)).toEqual({ sent: 1 });
    });

    it("respects the on/off setting and the licence", async () => {
        expect(await make({ cfg: { weeklyEmail: false } }).svc.run(NOW)).toEqual({ sent: 0 });
        const m = make();
        (m.svc as any).license = { has: async () => false };
        expect(await m.svc.run(NOW)).toEqual({ sent: 0 });
    });

    it("single-flight: a tick that does not win the lock runs nothing", async () => {
        vi.useFakeTimers();
        const { svc, seo, redis } = make({ acquired: false });
        svc.onModuleInit();
        await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000 + 10);
        svc.onModuleDestroy();
        vi.useRealTimers();
        expect(redis.tryAcquire).toHaveBeenCalledWith("sched:link-digest", expect.any(Number));
        expect(seo.internalLinks).not.toHaveBeenCalled();
    });
});

describe("deploy guard", () => {
    it("the first hourly tick after a start does nothing", async () => {
        vi.useFakeTimers();
        const { svc, redis } = make();
        svc.onModuleInit();
        await vi.advanceTimersByTimeAsync(60 * 60 * 1000 + 10);
        svc.onModuleDestroy();
        vi.useRealTimers();
        expect(redis.tryAcquire).not.toHaveBeenCalled();
    });
});

describe("dismissed pairs", () => {
    it("drop out of the finder (and are kept in hidden), the next candidate taking over", async () => {
        const base = await findLinkOpportunities(SITE);
        const first = base.opportunities.find((o) => o.anchor)!;
        const dismissed = new Set([dismissKey(first.sourceId, first.targetId)]);
        const r = await findLinkOpportunities(SITE, { dismissed });
        expect(r.opportunities.some((o) => o.sourceId === first.sourceId && o.targetId === first.targetId)).toBe(false);
        expect(r.opportunities.some((o) => o.candidates.some((c) => dismissed.has(`${o.sourceId}>${c.targetId}`)))).toBe(false);
        expect(r.hidden.some((h) => h.sourceId === first.sourceId && h.targetId === first.targetId)).toBe(true);
    });

    it("are capped at 2000, oldest dropped, and survive parsing", () => {
        let list: string[] = [];
        for (let i = 0; i < 2005; i++) list = withDismissed(list, `s${i}>t`);
        expect(list).toHaveLength(2000);
        expect(list[0]).toBe("s5>t");
        expect(parseLinkSettings({ dismissed: list, lastSentAt: "2026-11-30T00:00:00Z" }).dismissed).toHaveLength(2000);
    });
});

describe("link_opportunities template", () => {
    it("is registered, escapes page titles and phrases, and shows the top 5 with 'and N more'", () => {
        expect(DEFAULT_TEMPLATES.link_opportunities.subject).toContain("{{count}}");
        const html = fixtureDigestHtml();
        expect(html).not.toContain("<script>alert(1)</script>");
        expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
        expect(html).not.toContain("<b>damage</b>");
        expect(html).toContain("and 2 more");
        expect(html).toContain("7 internal links to review");
        expect(html).toContain("/seo/internal-links?from=digest");
        expect(html).toContain("Nothing goes live until you publish");
        expect(html).toContain('href="https://example.com/water-damage/lodi"');
    });

    it("renders safely with no vars", () => {
        const html = renderLinkDigest({});
        expect(html).not.toContain("{{count}}");
        expect(html).not.toContain("undefined");
    });

    it("escapes a hostile name and ignores non-http hrefs", () => {
        const v = linkDigestVars([{ sourceTitle: "x", sourcePath: "/x", anchor: "a", targetTitle: "y", targetUrl: "/y" }], "javascript:alert(1)", '<img src=x onerror=1>');
        expect(v.name).not.toContain("<");
        expect(v.rows).not.toContain("javascript:");
    });
});

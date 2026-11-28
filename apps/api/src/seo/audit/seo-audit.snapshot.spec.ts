import { describe, expect, it, vi } from "vitest";
import { make, page } from "./audit.harness";

/* eslint-disable @typescript-eslint/no-explicit-any */
describe("issue set snapshot", () => {
    it("20 concurrent issues() calls with no snapshot start exactly one build", async () => {
        const { audit, ledger } = make({ pages: [page("p1", "/a"), page("p2", "/b")] });
        ledger.push({ id: "r1", target: "p1", entryId: "p1", task: "page", url: "/a", contentHash: "r3:x", l1Findings: [], severity: 0 });
        const build = vi.spyOn(audit as any, "buildIssueSet");
        const answers = await Promise.all(Array.from({ length: 20 }, () => audit.issues("w")));
        expect(answers.every((a) => a.building === true && a.groups.length === 0)).toBe(true);
        await (audit as any).builds.get("w");
        expect(build).toHaveBeenCalledTimes(1);
        const ready = await audit.issues("w");
        expect(ready.building).toBeUndefined();
        expect(ready.counts.pages).toBe(1);
        expect(build).toHaveBeenCalledTimes(1); // reading the snapshot builds nothing
    });

    it("a run builds once at its end, not once per page", async () => {
        const pages = Array.from({ length: 30 }, (_, i) => page(`p${i}`, `/p${i}`));
        const { audit, store } = make({ pages });
        const build = vi.spyOn(audit as any, "buildIssueSet");
        await audit.auditWorkspace("w");
        expect(build).toHaveBeenCalledTimes(1);
        expect([...store.keys()].some((k) => k.startsWith("seo:issues-snap:"))).toBe(true);
    });

    it("an ignore or a single re-audit marks the snapshot stale and rebuilds off the read", async () => {
        const pages = [page("p1", "/a")];
        const { audit } = make({ pages });
        await audit.auditWorkspace("w");
        const build = vi.spyOn(audit as any, "buildIssueSet");
        await audit.setIgnored("w", "TECH_CANONICAL_MISSING", null, true);
        await (audit as any).builds.get("w");
        expect(build).toHaveBeenCalledTimes(1);
        pages[0].data = { metaTitle: "A new title that is long enough to read as a title" };
        await audit.auditEntry("w", "p1"); // standalone: marks stale, builds nothing inline
        expect(build).toHaveBeenCalledTimes(1);
        const served = await audit.issues("w");
        expect(served.stale).toBe(true); // the old snapshot is served while the new one builds
        await (audit as any).builds.get("w");
        expect(build).toHaveBeenCalledTimes(2);
        expect((await audit.issues("w")).stale).toBeUndefined();
    });
});

describe("own work", () => {
    it("a re-run with nothing changed reads no row one by one and writes unchanged rows in one update", async () => {
        const pages = Array.from({ length: 300 }, (_, i) => page(`p${i}`, `/p${i}`));
        const { audit, prisma } = make({ pages });
        await audit.auditWorkspace("w");
        const one = vi.spyOn(prisma.pageAudit, "findUnique");
        const upd = vi.spyOn(prisma.pageAudit, "update");
        const many = vi.spyOn(prisma.pageAudit, "updateMany");
        const r = await audit.auditWorkspace("w");
        expect(r.unchanged).toBe(300);
        expect(one).not.toHaveBeenCalled();
        expect(upd).not.toHaveBeenCalled();
        expect(many).toHaveBeenCalledTimes(1);
    });

    it("first run writes new rows with createMany and no per-page read", async () => {
        const pages = Array.from({ length: 250 }, (_, i) => page(`p${i}`, `/p${i}`));
        const { audit, prisma, ledger } = make({ pages });
        const one = vi.spyOn(prisma.pageAudit, "findUnique");
        const create = vi.spyOn(prisma.pageAudit, "createMany");
        await audit.auditWorkspace("w");
        expect(one).not.toHaveBeenCalled();
        expect(create).toHaveBeenCalled();
        expect(ledger).toHaveLength(250);
    });

    it("an inferred row counts as checked: a second run fetches nothing", async () => {
        const pages = Array.from({ length: 320 }, (_, i) => page(`p${i}`, `/p${i}`));
        const { audit, seo } = make({ pages, site: "https://x.com" });
        await audit.auditWorkspace("w");
        const first = seo.livePage.mock.calls.length;
        expect(first).toBeLessThan(320);
        const r = await audit.auditWorkspace("w");
        expect(r.fetched).toBe(0);
        expect(seo.livePage.mock.calls.length).toBe(first);
    });
});

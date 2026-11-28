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
        await new Promise((r) => setTimeout(r, 3)); // a stale mark in the same millisecond as a build start counts as stale
        await audit.auditEntry("w", "p1"); // standalone: marks stale, builds nothing inline
        expect(build).toHaveBeenCalledTimes(1);
        await new Promise((r) => setTimeout(r, 3));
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

describe("snapshot age and runs", () => {
    it("a snapshot older than 15 minutes is served flagged stale while it is rebuilt", async () => {
        const { audit, store } = make({ pages: [page("p1", "/a")] });
        await audit.auditWorkspace("w");
        const key = [...store.keys()].find((k) => k.startsWith("seo:issues-at:"))!;
        store.set(key, Date.now() - 16 * 60_000);
        const build = vi.spyOn(audit as any, "buildIssueSet");
        const served = await audit.issues("w");
        expect(served.stale).toBe(true);
        await (audit as any).builds.get("w");
        expect(build).toHaveBeenCalledTimes(1);
        expect((await audit.issues("w")).stale).toBeUndefined();
    });

    it("the run's end rebuilds even when a build from before its writes was in flight", async () => {
        const { audit } = make({ pages: [page("p1", "/a")] });
        let release!: () => void;
        const gate = new Promise<void>((r) => (release = r));
        const real = (audit as any).buildIssueSet.bind(audit);
        let calls = 0;
        vi.spyOn(audit as any, "buildIssueSet").mockImplementation(async (...a: unknown[]) => { if (++calls === 1) await gate; return real(...a); });
        void audit.issues("w"); // starts the first build, which waits
        const run = audit.auditWorkspace("w");
        await new Promise((r) => setTimeout(r, 20));
        release();
        await run;
        expect(calls).toBe(2);
        expect((await audit.issues("w")).stale).toBeUndefined();
    });

    it("a second run at once is refused, and a row deleted mid-run does not fail the run", async () => {
        const pages = Array.from({ length: 30 }, (_, i) => page(`p${i}`, `/p${i}`));
        const { audit, ledger } = make({ pages });
        await audit.auditWorkspace("w");
        for (const p of pages) p.changedAt = new Date(Date.now() + 60_000); // every page is rewritten next run
        const first = audit.auditWorkspace("w");
        await expect(audit.auditWorkspace("w")).rejects.toThrow(/already running/);
        ledger.splice(0, 5); // five rows vanish (the type was switched off, a delete) while the run is under way
        const r = await first;
        expect(r.failed).toBe(0);
        expect(await audit.runState("w")).toBeNull();
    });
});

describe("the request path reads text, not objects", () => {
    it("serves the snapshot text from memory when warm, and from the cache's text when cold, with the overlay in front", async () => {
        const { audit, store } = make({ pages: [page("p1", "/a"), page("p2", "/b")] });
        await audit.auditWorkspace("w");
        const reads = vi.spyOn((audit as any).cache, "getRaw");
        const warm = JSON.parse(await audit.issuesText("w"));
        expect(reads).not.toHaveBeenCalled(); // memory, nothing read or parsed
        expect(warm).toMatchObject({ run: null, counts: { pages: 2 } });
        expect(warm.stale).toBeUndefined();
        (audit as any).memo.clear(); // a restart
        const cold = JSON.parse(await audit.issuesText("w"));
        expect(reads).toHaveBeenCalledTimes(1);
        expect(cold).toEqual(warm);
        // The overlay: a run in progress and a stale mark.
        store.set("seo:audit-run:w", { done: 1, total: 2, startedAt: "t" });
        store.set("seo:issues-stale:w", Date.now() + 5);
        const live = JSON.parse(await audit.issuesText("w"));
        expect(live).toMatchObject({ run: { done: 1, total: 2 }, stale: true, counts: { pages: 2 } });
    });

    it("the endpoint streams exactly the text, in slices", async () => {
        const { SeoAuditController } = await import("./seo-audit.controller");
        const { audit } = make({ pages: [page("p1", "/a")] });
        await audit.auditWorkspace("w");
        const big = JSON.stringify({ run: null, x: "y".repeat(300_000) });
        vi.spyOn(audit, "issuesText").mockResolvedValue(big);
        const file = await new SeoAuditController(audit as any, null as any, null as any).issues({ workspaceId: "w" } as any);
        const parts: Buffer[] = [];
        for await (const c of file.getStream()) parts.push(Buffer.from(c));
        expect(parts.length).toBeGreaterThan(3);
        expect(Buffer.concat(parts).toString()).toBe(big);
    });
});

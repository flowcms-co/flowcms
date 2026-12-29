import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const { api, state, confirm, runAi, extractJson } = vi.hoisted(() => ({ api: vi.fn(), state: { bulk: true, from: null as string | null, ai: false }, confirm: vi.fn<(o?: unknown) => Promise<boolean>>(async () => true), runAi: vi.fn(), extractJson: vi.fn() }));
vi.mock("@/components/providers/ConfirmProvider", () => ({ confirm }));
vi.mock("@/lib/api", () => ({ api }));
vi.mock("next/navigation", () => ({ useSearchParams: () => ({ get: (k: string) => (k === "from" ? state.from : null) }) }));
vi.mock("next/link", () => ({ default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a> }));
vi.mock("@/components/providers/LicenseProvider", () => ({ usePlanIfAny: () => ({ has: () => state.bulk }) }));
vi.mock("@/lib/useAi", () => ({ useAiProviders: () => ({ hasProvider: state.ai }), runAi, extractJson, aiErrorMessage: () => "" }));
vi.mock("@/components/ui/Card", () => ({ default: ({ children }: { children: React.ReactNode }) => <div>{children}</div> }));
vi.mock("@/components/ui/Icon", () => ({ default: () => <i /> }));

import InternalLinks from "./InternalLinks";

const cand = (id: string) => ({ targetId: id, targetTitle: `Target ${id}`, targetUrl: `/t/${id}`, kind: "phrase" as const });
const opp = (src: string, id: string, anchor: string, extra: object = {}) => ({
    ...cand(id), sourceId: src, sourceTitle: `Page ${src}`, sourcePath: `/p/${src}`, anchor,
    snippet: anchor ? `…we mention ${anchor} here…` : "", candidates: [cand(id)], ...extra,
});
const SCAN = {
    opportunities: [opp("s1", "t1", "mold remediation"), opp("s1", "t2", "storm damage", { candidates: [cand("t2"), cand("t3")] }), opp("s2", "t4", "gutter cleaning"), { ...opp("s2", "t5", "", { kind: "hub" }) }],
    orphans: [{ id: "o1", path: "/lonely", title: "Lonely" }], unchecked: 2, pages: 10, total: 10, hidden: [],
    siteUrl: "https://example.com", scannedAt: "2026-11-30T09:00:00Z",
};
const posts = () => api.mock.calls.filter((c: unknown[]) => (c[1] as { method?: string } | undefined)?.method === "POST");

beforeEach(() => {
    api.mockReset();
    state.bulk = true;
    state.from = null;
    state.ai = false;
    confirm.mockReset();
    confirm.mockResolvedValue(true);
    runAi.mockReset();
    extractJson.mockReset();
    api.mockImplementation(async (p: string) => (p === "/seo/internal-links" ? structuredClone(SCAN) : p.endsWith("apply-many") ? { failed: [] } : { ok: true }));
});
afterEach(cleanup);

describe("Internal links review page", () => {
    it("groups rows by page, counts them, and structural rows have no checkbox or apply", async () => {
        render(<InternalLinks />);
        await screen.findByText("Page s1");
        expect(screen.getByText("Page s2")).toBeTruthy();
        expect(screen.getAllByRole("checkbox")).toHaveLength(3);
        expect(screen.getByText(/Add by hand/)).toBeTruthy();
        expect(screen.getAllByText("Apply")).toHaveLength(3);
        expect(screen.getByText("pages affected").previousSibling?.textContent).toBe("2");
        expect(screen.getByText("mold remediation").tagName).toBe("MARK");
        expect(screen.getAllByText("View live")[0].getAttribute("href")).toBe("https://example.com/p/s1");
    });

    it("Apply selected sends only the selected links, one request per page, then shows Saved as draft", async () => {
        render(<InternalLinks />);
        await screen.findByText("Page s1");
        const boxes = screen.getAllByRole("checkbox");
        fireEvent.click(boxes[0]);
        fireEvent.click(boxes[2]);
        fireEvent.click(screen.getByText("Apply selected (2)"));
        await waitFor(() => expect(posts()).toHaveLength(2));
        expect(posts().map((c: unknown[]) => [c[0], JSON.parse((c[1] as { body: string }).body)])).toEqual([
            ["/seo/internal-links/apply-many", { sourceId: "s1", links: [{ targetId: "t1", anchor: "mold remediation" }] }],
            ["/seo/internal-links/apply-many", { sourceId: "s2", links: [{ targetId: "t4", anchor: "gutter cleaning" }] }],
        ]);
        expect((await screen.findAllByText("Saved as draft")).length).toBe(2);
        expect(screen.getByText(/go live only when you publish/)).toBeTruthy();
    });

    it("uses the picked candidate target, and Dismiss calls the API and removes the row", async () => {
        render(<InternalLinks />);
        await screen.findByText("Page s1");
        fireEvent.change(screen.getByLabelText("Link target"), { target: { value: "1" } });
        fireEvent.click(screen.getAllByText("Dismiss")[1]);
        await waitFor(() => expect(posts()).toHaveLength(1));
        expect(posts()[0][0]).toBe("/seo/internal-links/dismiss");
        expect(JSON.parse((posts()[0][1] as { body: string }).body)).toEqual({ sourceId: "s1", targetId: "t3" });
        expect(await screen.findByText("Show dismissed (1)")).toBeTruthy();
    });

    it("shows the digest banner only with ?from=digest", async () => {
        state.from = "digest";
        const { unmount } = render(<InternalLinks />);
        await screen.findByText("Page s1");
        expect(screen.getByText("From your weekly email")).toBeTruthy();
        unmount();
        state.from = null;
        render(<InternalLinks />);
        await screen.findByText("Page s1");
        expect(screen.queryByText("From your weekly email")).toBeNull();
    });

    it("Community: single apply works, bulk and dismiss show the upgrade note", async () => {
        state.bulk = false;
        render(<InternalLinks />);
        await screen.findByText("Page s1");
        expect(screen.queryAllByRole("checkbox")).toHaveLength(0);
        expect(screen.queryByText("Dismiss")).toBeNull();
        expect(screen.getByText(/part of Link Assist/)).toBeTruthy();
        fireEvent.click(screen.getAllByText("Apply")[0]);
        await waitFor(() => expect(posts()[0][0]).toBe("/seo/internal-links/apply"));
    });

    const many = (n: number) => ({ ...SCAN, opportunities: Array.from({ length: n }, (_, i) => opp(`s${i % 4}`, `t${i}`, `phrase number ${i}`)) });

    it("Apply all over 10 links asks first with the page and link counts, and a no sends nothing", async () => {
        api.mockImplementation(async (p: string) => (p === "/seo/internal-links" ? structuredClone(many(12)) : { failed: [] }));
        confirm.mockResolvedValueOnce(false);
        render(<InternalLinks />);
        await screen.findByText("Page s0");
        fireEvent.click(screen.getByText("Apply all"));
        await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
        expect(confirm.mock.calls[0][0]).toMatchObject({ title: "Add 12 links?", message: expect.stringContaining("12 links across 4 pages") });
        expect(posts()).toHaveLength(0);
        fireEvent.click(screen.getByText("Apply all"));
        await waitFor(() => expect(posts()).toHaveLength(4));
    });

    it("10 links or fewer apply without asking", async () => {
        render(<InternalLinks />);
        await screen.findByText("Page s1");
        fireEvent.click(screen.getByText("Apply all"));
        await waitFor(() => expect(posts()).toHaveLength(2));
        expect(confirm).not.toHaveBeenCalled();
    });

    it("Refine with AI sends only the first 60 anchored rows and keeps structural rows", async () => {
        state.ai = true;
        const scan = { ...many(70), opportunities: [...many(70).opportunities, opp("s9", "t99", "")] };
        api.mockImplementation(async (p: string) => (p === "/seo/internal-links" ? structuredClone(scan) : { ok: true }));
        runAi.mockResolvedValue({ text: "x" });
        extractJson.mockReturnValue({ keep: [3, 1] });
        render(<InternalLinks />);
        await screen.findByText("Page s0");
        fireEvent.click(screen.getByText("Refine with AI"));
        await waitFor(() => expect(runAi).toHaveBeenCalledTimes(1));
        const lines = (runAi.mock.calls[0][0] as { prompt: string }).prompt.split("\n");
        expect(lines).toHaveLength(60);
        expect(lines[59]).toContain("phrase number 59");
        expect(await screen.findByText(/Refined with AI/)).toBeTruthy();
        expect(screen.getByText(/Add by hand/)).toBeTruthy();
    });

    it("Apply all names every page that failed, so a later error does not hide a page-changed one", async () => {
        let n = 0;
        api.mockImplementation(async (p: string) => {
            if (p === "/seo/internal-links") return structuredClone(SCAN);
            throw new Error(++n === 1 ? "This page changed while it was being saved." : "Target page not found.");
        });
        render(<InternalLinks />);
        await screen.findByText("Page s1");
        fireEvent.click(screen.getByText("Apply all"));
        expect(await screen.findByText(/Page s1: This page changed.*Page s2: Target page not found/)).toBeTruthy();
    });
});

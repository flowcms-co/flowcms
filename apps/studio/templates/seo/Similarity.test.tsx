import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { Cluster, Report } from "@/lib/similarity";

const { api, state } = vi.hoisted(() => ({ api: vi.fn(), state: { locked: false, cluster: null as string | null } }));
vi.mock("@/lib/api", () => {
    class ApiError extends Error {
        status: number;
        constructor(status: number, message: string) {
            super(message);
            this.status = status;
        }
    }
    return { api, ApiError };
});
vi.mock("next/navigation", () => ({ useSearchParams: () => ({ get: (k: string) => (k === "cluster" ? state.cluster : null) }) }));
vi.mock("@/components/providers/AuthProvider", () => ({ useAuth: () => ({ can: () => true }) }));
vi.mock("@/components/providers/JobsProvider", () => ({ useJobs: () => ({ enqueue: vi.fn(), jobs: [] }) }));
vi.mock("@/components/providers/LicenseProvider", () => ({ usePlan: () => ({ locked: () => state.locked, tierFor: () => "enterprise" }) }));
vi.mock("@/components/charts/Sparkline", () => ({ default: () => <div data-testid="spark" /> }));
vi.mock("./SimilarityRules", () => ({ default: () => <div>rules panel</div> }));

import { ApiError } from "@/lib/api";
vi.mock("@/components/ui/Card", () => ({ default: ({ children }: { children: unknown }) => <div>{children as never}</div> }));
import Similarity from "./Similarity";

const cluster = (key: string, extra: Partial<Cluster> = {}): Cluster => ({
    key, label: `Cluster ${key}`, hubId: null, pages: 10, meanPairwise: 0.4, medianClosest: 0.5, uniqueWords8: 105, uniqueWordsFull: 98, band: "amber", value: 10, valueSource: "pages", priority: 4,
    topPassages: [{ text: "water damage can spread fast", count: 7 }],
    worst: [{ id: "e1", path: `/svc/${key}-one`, words: 300, mean: 0.61, closest: 0.7, closestId: "e2", closestPath: `/svc/${key}-two`, uniqueFull: 0.2 }],
    ...extra,
});
const report = (clusters: Cluster[], ruleKey = "r"): Report => ({ ruleKey, createdAt: "2026-11-20T10:00:00Z", result: { pages: 20, clusters } });
const serve = (reports: Report[], history: unknown = { reports: [] }) => api.mockImplementation(async (path: string) => {
    if (path === "/seo/similarity") return { reports };
    if (path.startsWith("/seo/similarity/history")) return history;
    return {};
});

beforeEach(() => { api.mockReset(); state.locked = false; state.cluster = null; });
afterEach(cleanup);

describe("Similarity page", () => {
    it("lists clusters by priority with band chips, impressions and the full-cluster figure", async () => {
        serve([report([cluster("low", { priority: 1, band: "green" }), cluster("high", { priority: 90, band: "red", valueSource: "impressions" }), cluster("noidx", { priority: 500, allNoindex: true })])]);
        render(<Similarity />);
        await screen.findByText("Cluster high");
        const rows = screen.getAllByRole("listitem").map((li) => li.textContent ?? "");
        expect(rows.map((t) => /Cluster (high|low|noidx)/.exec(t)![1])).toEqual(["high", "low", "noidx"]);
        expect(screen.getByText("Too similar").getAttribute("data-band")).toBe("red");
        expect(screen.getByText("Healthy").getAttribute("data-band")).toBe("green");
        expect(rows[0]).toContain("by impressions");
        expect(rows[0]).toContain("98 across all 10 pages");
        expect(rows[2]).toContain("all noindex");
    });

    it("on Community shows the upgrade lock and no drill-down data", async () => {
        state.locked = true;
        const { worst, topPassages, ...bare } = cluster("a");
        void worst; void topPassages;
        serve([report([bare])]);
        render(<Similarity />);
        fireEvent.click(await screen.findByText("Cluster a"));
        expect(await screen.findByText("See what to rewrite")).toBeTruthy();
        expect(screen.queryByText("/svc/a-one")).toBeNull();
        expect(screen.queryByText(/water damage can spread/)).toBeNull();
        expect(api).not.toHaveBeenCalledWith(expect.stringContaining("/history"));
    });

    it("opens a cluster to its worst pages, passages and trend", async () => {
        serve([report([cluster("a")])], { reports: [0.5, 0.45, 0.4].map((m) => ({ createdAt: "x", clusters: [{ key: "a", meanPairwise: m }] })) });
        render(<Similarity />);
        fireEvent.click(await screen.findByText("Cluster a"));
        const link = await screen.findByText("/svc/a-one");
        expect(link.closest("a")?.getAttribute("href")).toBe("/content/editor?id=e1");
        expect(screen.getByText("/svc/a-two").closest("a")?.getAttribute("href")).toBe("/content/editor?id=e2");
        expect(screen.getByText(/on 7 of 10 pages/)).toBeTruthy();
        expect(await screen.findByTestId("spark")).toBeTruthy();
    });

    it("?cluster= opens that cluster on load", async () => {
        state.cluster = "r:b";
        serve([report([cluster("a"), cluster("b")])]);
        render(<Similarity />);
        expect(await screen.findByText("/svc/b-one")).toBeTruthy();
        expect(screen.queryByText("/svc/a-one")).toBeNull();
    });

    it("explains each empty state", async () => {
        serve([]);
        const { unmount } = render(<Similarity />);
        expect(await screen.findByText("No scan yet")).toBeTruthy();
        expect(screen.getByRole("button", { name: /scan now/i })).toBeTruthy();
        unmount();
        serve([report([])]);
        const second = render(<Similarity />);
        expect(await screen.findByText("No clusters found")).toBeTruthy();
        expect(screen.getByText(/two references/)).toBeTruthy();
        second.unmount();
        api.mockRejectedValue(new ApiError(403, "Forbidden"));
        render(<Similarity />);
        await waitFor(() => expect(screen.getByText("No access")).toBeTruthy());
        expect(within(document.body).queryByText("rules panel")).toBeNull();
    });
});

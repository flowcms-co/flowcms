import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import type { PageView } from "@/lib/similarity";

const { api } = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/lib/api", () => ({ api }));
import SimilarityBadge from "./SimilarityBadge";

const view = (extra: Partial<PageView> = {}): PageView => ({ ruleKey: "r", clusterKey: "c", label: "Water Damage", pages: 12, band: "amber", clusterPercent: 0.4, stored: 0.37, scannedAt: null, percent: 0.37, siblings: 11, sampled: false, ...extra });
beforeEach(() => { api.mockReset(); });
afterEach(cleanup);

describe("SimilarityBadge", () => {
    it("shows the figure, the closest page and the shared passages, and posts the open draft", async () => {
        api.mockResolvedValue(view({ closest: 0.64, closestTitle: "Lodi, CA", passages: [{ text: "we repair every kind of roof damage", count: 9 }] }));
        const draft = { body: "<p>edited</p>" };
        render(<SimilarityBadge entryId="e1" getDraft={() => draft} tick={1} />);
        expect(await screen.findByText("37% shared with its cluster · closest: Lodi, CA 64%")).toBeTruthy();
        expect(screen.getByText(/we repair every kind of roof damage/)).toBeTruthy();
        expect(api).toHaveBeenCalledWith("/seo/similarity/page/e1/check", { method: "POST", body: JSON.stringify({ data: draft }) });
    });

    it("on Community shows the number only", async () => {
        api.mockResolvedValue(view());
        render(<SimilarityBadge entryId="e1" getDraft={() => ({})} tick={1} />);
        expect(await screen.findByText("37% shared with its cluster")).toBeTruthy();
        expect(screen.queryByText(/closest/)).toBeNull();
        expect(screen.queryByText(/Shared passages/)).toBeNull();
    });

    it("renders nothing for a page outside every cluster", async () => {
        api.mockResolvedValue(null);
        const { container } = render(<SimilarityBadge entryId="e1" getDraft={() => ({})} tick={1} />);
        await new Promise((r) => setTimeout(r, 900));
        expect(container.textContent).toBe("");
    });

    it("stops posting after a null answer until the slug changes", async () => {
        api.mockResolvedValue(null);
        const { rerender } = render(<SimilarityBadge entryId="e1" getDraft={() => ({})} tick={1} scope="a" />);
        await new Promise((r) => setTimeout(r, 900));
        expect(api).toHaveBeenCalledTimes(1);
        rerender(<SimilarityBadge entryId="e1" getDraft={() => ({})} tick={2} scope="a" />);
        await new Promise((r) => setTimeout(r, 900));
        expect(api).toHaveBeenCalledTimes(1);
        rerender(<SimilarityBadge entryId="e1" getDraft={() => ({})} tick={3} scope="b" />);
        await new Promise((r) => setTimeout(r, 900));
        expect(api).toHaveBeenCalledTimes(2);
    });
});

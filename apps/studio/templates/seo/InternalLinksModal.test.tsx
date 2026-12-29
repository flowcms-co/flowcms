import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const { api, ApiError } = vi.hoisted(() => ({ api: vi.fn(), ApiError: class extends Error {} }));
vi.mock("@/lib/api", () => ({ api, ApiError }));
vi.mock("@/components/ui/Icon", () => ({ default: () => <i /> }));

import InternalLinksModal from "./InternalLinksModal";

const opp = (n: number) => ({ sourceId: `s${n}`, sourceTitle: `Page ${n}`, targetId: `t${n}`, targetTitle: `Target ${n}`, targetUrl: `/t${n}`, anchor: `phrase ${n}`, snippet: "" });
afterEach(cleanup);

describe("Link opportunities modal", () => {
    it("Add all keeps an earlier page-changed answer on screen after a later success", async () => {
        let posts = 0;
        api.mockImplementation(async (p: string) => {
            if (p === "/seo/internal-links") return { opportunities: [opp(1), opp(2)] };
            if (++posts === 1) throw new ApiError("This page changed while it was being saved. Try again.");
            return { ok: true };
        });
        render(<InternalLinksModal open onClose={() => {}} />);
        fireEvent.click(await screen.findByText("Add all (2)"));
        await waitFor(() => expect(screen.getByText("Added")).toBeTruthy());
        await waitFor(() => expect(screen.getByText(/Page 1: This page changed/)).toBeTruthy());
    });
});

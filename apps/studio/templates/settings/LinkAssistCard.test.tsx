import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import LinkAssistCard from "./LinkAssistCard";
import { api } from "@/lib/api";

vi.hoisted(() => {
    window.matchMedia = ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false, onchange: null })) as never;
});
vi.mock("@/lib/api", () => ({ api: vi.fn(), ApiError: class ApiError extends Error {} }));
vi.mock("next/link", () => ({ default: ({ children, href }: { children: React.ReactNode; href: string }) => <a href={href}>{children}</a> }));
vi.mock("@/components/providers/AuthProvider", () => ({ useAuth: () => ({ can: () => true }) }));
let licensed = true;
vi.mock("@/components/providers/LicenseProvider", () => ({
    usePlan: () => ({ has: () => licensed, locked: () => !licensed, tierFor: () => "enterprise" }),
}));

afterEach(() => {
    cleanup();
    licensed = true;
    vi.clearAllMocks();
});

describe("Settings > Link Assist", () => {
    it("shows the upgrade note and calls nothing without the feature", () => {
        licensed = false;
        render(<LinkAssistCard />);
        expect(screen.getByText("Upgrade to Enterprise")).toBeTruthy();
        expect(vi.mocked(api)).not.toHaveBeenCalled();
    });

    it("saves the never-link list and density with the feature", async () => {
        const stored = { enabled: true, maxLinks: 5, neverIds: ["e1"], neverPaths: [] };
        vi.mocked(api).mockImplementation(async (_p: string, o?: RequestInit) => (o?.method === "PUT" ? JSON.parse(String(o.body)) : stored) as never);
        render(<LinkAssistCard />);
        const box = await screen.findByPlaceholderText("/pest-control/ants");
        fireEvent.change(box, { target: { value: "/pest-control/ants\n/garbage-disposal-repair" } });
        fireEvent.change(screen.getByLabelText("Most suggested links per page"), { target: { value: "3" } });
        fireEvent.click(screen.getByText("Save"));
        await waitFor(() => expect(vi.mocked(api)).toHaveBeenCalledWith("/seo/link-assist/settings", { method: "PUT", body: JSON.stringify({ enabled: true, maxLinks: 3, neverIds: ["e1"], neverPaths: ["/pest-control/ants", "/garbage-disposal-repair"], weeklyEmail: true }) }));
        expect(await screen.findByText("Saved")).toBeTruthy();
    });
});

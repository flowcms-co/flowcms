import { render } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import ActivityCard, { toActivityRows, visibleRows } from "./ActivityCard";

const dashboard = vi.hoisted(() => ({ data: null as unknown, loading: false, error: false }));
vi.mock("@/components/ui/Card", () => ({ default: ({ children }: { children: ReactNode }) => children }));
vi.mock("@/lib/useDashboard", () => ({ useDashboard: () => dashboard }));
vi.mock("framer-motion", () => ({ useReducedMotion: () => true, motion: { div: ({ children }: { children: ReactNode }) => <div>{children}</div> } }));

const ev = (id: string, role: string, roleName: string, action: string) => ({ id, entryId: `e${id}`, person: "P", role, roleName, action, target: "T", type: "Page", at: new Date().toISOString() });

describe("activity rows", () => {
    const rows = toActivityRows([
        ...Array.from({ length: 6 }, (_, i) => ev(`a${i}`, "admin", "Admin", "edited")),
        ev("c", "legal_reviewer", "Legal Reviewer", "archived"),
        ev("s", "system", "Automation", "published"),
        ev("x", "search_strategist", "Search Strategist", "unpublished"),
    ]);

    it("keeps custom roles and automation as themselves, not as Editor", () => {
        expect(rows.find((r) => r.id === "c")).toMatchObject({ role: "other", roleName: "Legal Reviewer", action: "archived" });
        expect(rows.find((r) => r.id === "s")).toMatchObject({ role: "system", roleName: "Automation" });
        expect(rows.find((r) => r.id === "x")).toMatchObject({ role: "seo", action: "unpublished" });
    });

    it("filters before cutting to five, so a filter cannot empty a list with matches", () => {
        expect(visibleRows(rows, ["other", "system"], 5).map((r) => r.id)).toEqual(["c", "s"]);
        expect(visibleRows(rows, ["admin"], 5)).toHaveLength(5);
    });
});

describe("agent rows", () => {
    it("show the agent picture, not initials", () => {
        dashboard.data = { activity: [{ ...ev("g", "system", "Agent", "edited"), person: "Flow Agent · City pages script", kind: "agent" }] };
        const { container, queryByText } = render(<ActivityCard />);
        expect(container.querySelector('img[src="/brand/icon.svg"]')).not.toBeNull();
        expect(queryByText("FA")).toBeNull();
    });
});

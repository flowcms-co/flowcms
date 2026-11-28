import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { aiFixable } from "@/lib/similarity";

const { enqueue } = vi.hoisted(() => ({ enqueue: vi.fn() }));
vi.mock("@/components/providers/JobsProvider", () => ({ useJobs: () => ({ enqueue }) }));
import BatchFixModal from "./BatchFixModal";

afterEach(() => { cleanup(); enqueue.mockReset(); });
const pages = [{ id: "a", url: "/a", title: "A" }, { id: "b", url: "/b", title: "B" }];

describe("Fix all with AI", () => {
    it("never offers or sends SIMILARITY_CLUSTER, but still fixes other groups", () => {
        expect(aiFixable("SIMILARITY_CLUSTER")).toBe(false);
        const { rerender } = render(<BatchFixModal group={{ key: "SIMILARITY_CLUSTER", title: "Similar pages", fix: "instructions", pages }} onClose={() => {}} />);
        expect(screen.queryByRole("button", { name: /Fix all/ })).toBeNull();
        expect(enqueue).not.toHaveBeenCalled();
        rerender(<BatchFixModal group={{ key: "THIN_CONTENT", title: "Thin", fix: "editor", pages }} onClose={() => {}} />);
        expect(screen.getByRole("button", { name: /Fix all 2/ })).toBeTruthy();
    });
});

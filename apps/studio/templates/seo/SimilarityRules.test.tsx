import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";

const { api } = vi.hoisted(() => ({ api: vi.fn() }));
vi.mock("@/lib/api", () => ({ api }));
const { confirm } = vi.hoisted(() => ({ confirm: vi.fn() }));
vi.mock("@/components/providers/ConfirmProvider", () => ({ confirm }));

vi.mock("@/components/ui/Card", () => ({ default: ({ children }: { children: unknown }) => <div>{children as never}</div> }));
import SimilarityRules from "./SimilarityRules";

const rule = { key: "city-pages", contentTypeApiId: "cityroofs", groupByField: "service", hubField: "service", maskFields: ["city.cityName"], excludeFields: [], includeDrafts: true };

beforeEach(() => { api.mockReset(); confirm.mockReset(); });
afterEach(cleanup);

describe("rule editor", () => {
    it("shows the server's 400 message under the bands and keeps the form open", async () => {
        api.mockImplementation(async (path: string, opts?: RequestInit) => {
            if (path === "/seo/similarity/rules" && !opts) return { rules: [rule], suggested: false };
            if (path === "/content-types") return [];
            throw new Error("The green overlap limit can't be above the red one.");
        });
        render(<SimilarityRules />);
        fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
        fireEvent.change(screen.getByLabelText("Green: shared up to (%)"), { target: { value: "70" } });
        fireEvent.click(screen.getByRole("button", { name: "Save" }));
        expect((await screen.findByRole("alert")).textContent).toContain("green overlap limit");
        expect(screen.getByLabelText("Green: shared up to (%)")).toBeTruthy();
        const put = api.mock.calls.find(([, o]) => o?.method === "PUT")!;
        expect(JSON.parse(put[1].body).bands).toEqual({ greenMean: 0.7 });
    });

    it("marks suggested rules, saving one stores every suggestion, delete asks first", async () => {
        const second = { ...rule, key: "other" };
        api.mockImplementation(async (path: string, opts?: RequestInit) => (path === "/seo/similarity/rules" && !opts ? { rules: [rule, second], suggested: true } : path === "/content-types" ? [] : {}));
        render(<SimilarityRules />);
        expect((await screen.findAllByText("Suggested")).length).toBe(2);
        fireEvent.click(screen.getAllByRole("button", { name: "Review and save" })[0]);
        fireEvent.click(screen.getByRole("button", { name: "Save rule" }));
        await waitFor(() => expect(api.mock.calls.filter(([, o]) => o?.method === "PUT").map(([p]) => p)).toEqual(["/seo/similarity/rules/other", "/seo/similarity/rules/city-pages"]));
    });

    it("deletes a stored rule only after the confirm dialog says yes", async () => {
        api.mockImplementation(async (path: string, opts?: RequestInit) => (path === "/seo/similarity/rules" && !opts ? { rules: [rule], suggested: false } : path === "/content-types" ? [] : {}));
        confirm.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
        render(<SimilarityRules />);
        const del = await screen.findByLabelText("Delete city-pages");
        fireEvent.click(del);
        await waitFor(() => expect(confirm).toHaveBeenCalledTimes(1));
        expect(api.mock.calls.some(([, o]) => o?.method === "DELETE")).toBe(false);
        fireEvent.click(del);
        await waitFor(() => expect(api.mock.calls.some(([, o]) => o?.method === "DELETE")).toBe(true));
    });
});

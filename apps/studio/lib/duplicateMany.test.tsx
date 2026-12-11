import { describe, expect, it } from "vitest";
import { duplicateMany, duplicatesDirectly } from "./duplicateMany";

describe("duplicateMany", () => {
    it("goes direct for 1 to 10 items and to the queue above that", () => {
        expect(duplicatesDirectly(1)).toBe(true);
        expect(duplicatesDirectly(10)).toBe(true);
        expect(duplicatesDirectly(11)).toBe(false);
        expect(duplicatesDirectly(0)).toBe(false);
    });

    it("shows each copy as soon as it exists, two at a time", async () => {
        let running = 0;
        let peak = 0;
        const seen: string[] = [];
        const res = await duplicateMany(
            ["a", "b", "c", "d", "e"],
            async (id) => {
                running++;
                peak = Math.max(peak, running);
                await new Promise((r) => setTimeout(r, 5));
                running--;
                return { id: `${id}-copy` };
            },
            (item) => seen.push(item.id),
        );
        expect(peak).toBe(2);
        expect(res).toEqual({ done: 5, failed: [] });
        expect(seen.sort()).toEqual(["a-copy", "b-copy", "c-copy", "d-copy", "e-copy"]);
    });

    it("one failure does not stop the rest", async () => {
        const res = await duplicateMany(["a", "b", "c"], async (id) => { if (id === "b") throw new Error("no"); return id; }, () => undefined);
        expect(res.done).toBe(2);
        expect(res.failed).toEqual([{ id: "b", reason: "no" }]);
    });
});

// @vitest-environment jsdom
/// <reference lib="dom" />
import { describe, expect, it } from "vitest";
import { elementHtml, elementProblems, expandElements, storedElements, ELEMENTS_JS } from "./index";
import { tidyRich } from "../tidy";

const P = (low: number, high = low) => ({ low, high });
const cfg = (secondLabel = "Large") => ({
    title: "Price",
    base: P(0),
    minimum: P(0),
    fields: [
        { id: "kind", type: "choice", label: "Kind", display: "buttons", default: "Small", options: [{ label: "Small", add: P(10) }, { label: secondLabel, add: P(50) }] },
        { id: "way", type: "choice", label: "Way", display: "select", default: "One", options: [{ label: "One" }, { label: "Two", add: P(5) }] },
        { id: "size", type: "number", label: "Size", unit: "", min: 1, max: 9, step: 1, default: 1, rate: P(100) },
        { id: "extra", type: "addon", label: "Extra", default: false, add: P(1000) },
    ],
    result: { label: "Cost", unit: "total", showYearly: false, breakdown: false, note: "", coverage: "", advice: [] },
});
const values = (label?: string) => ({ preset: "builder", config: cfg(label) });
const choice = { kind: "Large", way: "Two", size: 3, extra: true };
const stored = (open: Record<string, string | number | boolean> = choice, id: string | undefined = "t1") => elementHtml("calculator", values(), id, open);
const dom = (html: string) => {
    const box = document.createElement("div");
    box.innerHTML = html;
    return box;
};
const price = (box: Element) => box.querySelector(".el-res .v")!.textContent;
/** A stored tag with a hand-written data-open attribute. */
const raw = (attr: string) => elementHtml("calculator", values()).replace(" data-values", ` ${attr} data-values`);

describe("opening choice", () => {
    it("is stored between the template id and the values, escaped", () => {
        expect(stored({ kind: "Large" })).toContain('data-template="t1" data-open="{&quot;kind&quot;:&quot;Large&quot;}" data-values="');
        expect(storedElements(stored())[0].open).toEqual(choice);
        expect(elementHtml("calculator", values())).not.toContain("data-open");
        expect("open" in storedElements(elementHtml("calculator", values()))[0]).toBe(false);
    });

    it("sets the selected inputs, the price and the shipped config, and stays after the script binds", () => {
        const out = expandElements(stored());
        expect(out).not.toContain("data-open");
        const box = dom(out);
        const check = () => {
            expect(box.querySelector('button[aria-pressed="true"]')!.getAttribute("data-v")).toBe("Large");
            expect(box.querySelector("select")!.value).toBe("Two");
            expect(box.querySelector<HTMLInputElement>('input[type="number"]')!.value).toBe("3");
            expect(box.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked).toBe(true);
            expect(price(box)).toBe("$1,355");
        };
        check();
        const shipped = JSON.parse(box.querySelector(".el-calc")!.getAttribute("data-config")!);
        expect(shipped.fields.map((f: { default: unknown }) => f.default)).toEqual(["Large", "Two", 3, true]);
        document.body.replaceChildren(box);
        new Function(ELEMENTS_JS)();
        check();
    });

    it("applies over the live template without changing it", () => {
        const live = { preset: "builder", config: cfg() };
        Object.assign(live.config.fields[0], { options: [{ label: "Small", add: P(10) }, { label: "Large", add: P(70) }] });
        const before = JSON.stringify(live);
        expect(price(dom(expandElements(stored({ kind: "Large" }), { t1: live })))).toBe("$170");
        expect(JSON.stringify(live)).toBe(before);
        expect(price(dom(expandElements(stored({ kind: "Large" }))))).toBe("$150");
    });

    it("leaves the calculator out when a template edit breaks the choice", () => {
        const renamed = new Map([["t1", values("Huge")]]);
        expect(expandElements(`<p>a</p>${stored({ kind: "Large" })}<p>b</p>`, renamed)).toBe("<p>a</p><p>b</p>");
        expect(expandElements(stored({ gone: true }), new Map([["t1", values()]]))).toBe("");
        expect(expandElements(stored(), { t1: { preset: "drying-cost", rateClean: 1, rateGray: 2, rateBlack: 3 } })).toBe("");
        // The same rename is not a save problem: saving only sees the stored copy.
        expect(elementProblems(stored({ kind: "Large" }))).toEqual([]);
    });

    it.each([
        ["an unknown field", { nope: "x" }, /does not exist/],
        ["the plan, which is not a field", { plan: "x" }, /does not exist/],
        ["an unknown label", { kind: "large" }, /not one of the options/],
        ["a number below the minimum", { size: 0 }, /from 1 to 9/],
        ["a number above the maximum", { size: 10 }, /from 1 to 9/],
        ["a number given as text", { size: "3" }, /from 1 to 9/],
        ["an add-on given as text", { extra: "true" }, /ticked or not ticked/],
        ["too many fields", Object.fromEntries([..."abcdefghi"].map((k) => [k, 1])), /at most 8/],
    ])("reports %s and leaves the calculator out", (_, open, message) => {
        const html = stored(open as Record<string, string>, undefined);
        expect(elementProblems(html).join(" ")).toMatch(message);
        expect(expandElements(html)).toBe("");
    });

    it.each(['data-open="{broken"', 'data-open=""', "data-open", "data-open=x", 'data-open="[1]"', 'data-open="null"', "DATA-OPEN='7'"])("never treats %s as no choice", (attr) => {
        expect(elementProblems(raw(attr)).join(" ")).toMatch(/could not be read/);
        expect(expandElements(raw(attr))).toBe("");
    });

    it("is refused on anything but a builder calculator", () => {
        const html = elementHtml("calculator", { preset: "insurance-out-of-pocket" }, undefined, { kind: "Large" });
        expect(elementProblems(html).join(" ")).toMatch(/made with the builder/);
        expect(expandElements(html)).toBe("");
    });

    it("is read as an attribute, not as text inside another value", () => {
        const html = elementHtml("calculator", { preset: "builder", config: { ...cfg(), title: "a data-open=x b" } });
        expect("open" in storedElements(html)[0]).toBe(false);
        expect(expandElements(html)).toContain("el-calc");
    });

    it("keeps hostile text inert", () => {
        const label = `"><script>alert(1)</script>'`;
        const html = elementHtml("calculator", values(label), undefined, { kind: label });
        expect(html).not.toContain("<script");
        const out = expandElements(html);
        expect(out).not.toContain("<script");
        expect(dom(out).querySelector('button[aria-pressed="true"]')!.getAttribute("data-v")).toBe(label);
        const bad = elementHtml("calculator", values(), undefined, { [label]: 1 });
        expect(bad).not.toContain("<script");
        expect(expandElements(bad)).toBe("");
    });

    it("survives the tidy pass", () => {
        expect(tidyRich(stored()).value).toContain(stored());
    });
});

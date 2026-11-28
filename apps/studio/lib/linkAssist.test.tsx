import { render, screen, fireEvent, cleanup } from "@testing-library/react";
import { LinkAssistPopover } from "@/components/editor/LinkAssist";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Editor } from "@tiptap/react";
import { richTextExtensions } from "./tiptap";
import { buildMatcher, createLinkAssist, linkAssistKey, scanDoc, SCAN_DELAY_MS, type Hit, type LinkTarget } from "./linkAssist";

vi.mock("@/lib/api", () => ({ api: vi.fn(), uploadFile: vi.fn(), mediaUrl: (u: string) => u, ApiError: class extends Error {} }));
vi.mock("@/components/providers/LicenseProvider", () => ({ usePlanIfAny: () => null }));

const T = (id: string, path: string, phrases: [string, "keyword" | "title" | "phrase"][], impressions = 0): LinkTarget => ({ id, path, title: id, impressions, phrases: phrases.map(([text, kind]) => ({ text, kind })) });
const TARGETS = [
    T("hub", "/water-damage", [["water damage restoration", "keyword"], ["drying cost", "phrase"]], 5),
    T("lodi", "/water-damage/lodi", [["water damage restoration", "title"]], 50),
    T("self", "/roof-repair", [["roof repair", "title"]]),
    T("gutters", "/gutter-cleaning", [["gutter cleaning", "title"]]),
];
const HTML = "<p>We offer water damage restoration and roof repair. Ask about drying cost or gutter cleaning.</p><h2>Roof repair guide</h2><p>See <a href=\"/gutter-cleaning\">gutter cleaning</a> too.</p>";

const mounted: Editor[] = [];
afterEach(() => { cleanup(); mounted.forEach((e) => e.destroy()); mounted.length = 0; vi.useRealTimers(); });
const open = (withPlugin: boolean, onOpen: (h: Hit | null) => void = () => {}, selfId?: string) => {
    const la = createLinkAssist({ getMatcher: () => buildMatcher(TARGETS), getSelfId: () => selfId, onOpen });
    const editor = new Editor({ extensions: [...richTextExtensions(""), ...(withPlugin ? [la.extension] : [])], content: HTML });
    mounted.push(editor);
    return editor;
};

describe("Link Assist", () => {
    it("never changes the document: getHTML is identical with the plugin on and off", () => {
        vi.useFakeTimers();
        const off = open(false).getHTML();
        const on = open(true);
        vi.advanceTimersByTime(SCAN_DELAY_MS + 10);
        expect(linkAssistKey.getState(on.state)!.deco.find().length).toBeGreaterThan(0);
        expect(on.getHTML()).toBe(off);
    });

    it("marks phrases outside headings and links, never the page itself, ranked keyword > title > phrase", () => {
        const doc = open(false, undefined).state.doc;
        const hits = scanDoc(doc, buildMatcher(TARGETS), { selfId: "self" });
        expect(hits.map((h) => h.text)).toEqual(["water damage restoration", "drying cost"]);
        expect(hits[0].candidates.map((t) => t.id)).toEqual(["hub", "lodi"]);
        expect(hits[0].candidates.length).toBeLessThanOrEqual(5);
        // roof repair is the page itself, gutter cleaning is already linked, the heading is skipped.
        expect(scanDoc(doc, buildMatcher(TARGETS)).map((h) => h.text)).toContain("roof repair");
    });

    it("inserts the routed path as a link and leaves the text alone", () => {
        vi.useFakeTimers();
        const e = open(true, undefined, "self");
        vi.advanceTimersByTime(SCAN_DELAY_MS + 10);
        const d = linkAssistKey.getState(e.state)!.deco.find()[0];
        e.chain().setTextSelection({ from: d.from, to: d.to }).setLink({ href: "/water-damage/lodi" }).run();
        expect(e.getHTML()).toContain('<a href="/water-damage/lodi">water damage restoration</a>');
    });

    it("opens with the clicked hit and Ignore here hides the phrase", () => {
        vi.useFakeTimers();
        let hit: Hit | null = null;
        const e = open(true, (h) => { hit = h; }, "self");
        vi.advanceTimersByTime(SCAN_DELAY_MS + 10);
        const d = linkAssistKey.getState(e.state)!.deco.find()[0];
        e.view.someProp("handleClick", (f) => f(e.view, d.from + 2, new MouseEvent("click")));
        expect((hit as Hit | null)?.text).toBe("water damage restoration");
        e.view.dispatch(e.state.tr.setMeta(linkAssistKey, { ignore: "water damage restoration" }));
        expect(linkAssistKey.getState(e.state)!.deco.find().map((x) => (x.spec as { hit: Hit }).hit.text)).toEqual(["drying cost"]);
        vi.advanceTimersByTime(SCAN_DELAY_MS + 10);
        expect(linkAssistKey.getState(e.state)!.deco.find().length).toBe(1);
    });

    it("the popover lists at most 5 targets and Insert writes the routed path", () => {
        const many = Array.from({ length: 8 }, (_, i) => T(`m${i}`, `/svc/city-${i}`, [["roof repair", "title"]], i));
        const [hit] = scanDoc(open(false).state.doc, buildMatcher(many));
        expect(hit.candidates.length).toBe(5);
        const e = open(false);
        const close = vi.fn();
        render(<LinkAssistPopover editor={e} open={{ hit, x: 0, y: 0 }} close={close} />);
        expect(screen.getAllByRole("button", { name: "Insert" }).length).toBe(5);
        fireEvent.click(screen.getAllByRole("button", { name: "Insert" })[0]);
        expect(e.getHTML()).toContain('<a href="/svc/city-7">roof repair</a>');
        expect(close).toHaveBeenCalled();
    });

    it("an edit closes an open suggestion, and Alt+Enter opens the one under the caret from the keyboard", () => {
        vi.useFakeTimers();
        const calls: [Hit | null, boolean | undefined][] = [];
        const la = createLinkAssist({ getMatcher: () => buildMatcher(TARGETS), getSelfId: () => "self", onOpen: (h, _v, kb) => calls.push([h, kb]) });
        const e = new Editor({ extensions: [...richTextExtensions(""), la.extension], content: HTML });
        mounted.push(e);
        vi.advanceTimersByTime(SCAN_DELAY_MS + 10);
        const d = linkAssistKey.getState(e.state)!.deco.find()[0];
        e.commands.setTextSelection(d.from + 3);
        // Plain Enter never opens it (it stays a new line); Alt+Enter does.
        const plugin = e.state.plugins.find((p) => (p as unknown as { key: string }).key.startsWith("linkAssist"))!;
        expect(plugin.props.handleKeyDown?.call(plugin, e.view, new KeyboardEvent("keydown", { key: "Enter" }))).toBe(false);
        expect(plugin.props.handleKeyDown?.call(plugin, e.view, new KeyboardEvent("keydown", { key: "Enter", altKey: true }))).toBe(true);
        expect(calls.at(-1)?.[0]?.text).toBe("water damage restoration");
        expect(calls.at(-1)?.[1]).toBe(true);
        calls.length = 0;
        e.commands.insertContentAt(1, "x");
        expect(calls[0][0]).toBeNull();
    });

    it("the popover closes on Escape and on a click outside, not on a click inside", () => {
        const many = Array.from({ length: 2 }, (_, i) => T(`m${i}`, `/svc/city-${i}`, [["roof repair", "title"]], i));
        const [hit] = scanDoc(open(false).state.doc, buildMatcher(many));
        const e = open(false);
        const close = vi.fn();
        render(<LinkAssistPopover editor={e} open={{ hit, x: 0, y: 0, viaKeyboard: true }} close={close} />);
        expect(document.activeElement?.textContent).toBe("Insert");
        fireEvent.mouseDown(screen.getByRole("dialog"));
        expect(close).not.toHaveBeenCalled();
        fireEvent.mouseDown(document.body);
        expect(close).toHaveBeenCalledTimes(1);
        fireEvent.keyDown(window, { key: "Escape" });
        expect(close).toHaveBeenCalledTimes(2);
    });

    it("a target missing from the index (noindex, never-link: the server leaves them out) is never marked", () => {
        expect(buildMatcher([])("water damage restoration here")).toEqual([]);
    });
});

describe("matcher cost", () => {
    it("matches a typed paragraph against 1,500 targets in under 16 ms", () => {
        const wordsOf = (i: number) => [`alpha${i % 97}`, `service${i}`, "repair"];
        const targets = Array.from({ length: 1500 }, (_, i) => T(`t${i}`, `/p/${i}`, [[wordsOf(i).join(" "), "title"], [`${wordsOf(i)[0]} guide ${i}`, "phrase"]]));
        const find = buildMatcher(targets);
        const text = Array.from({ length: 300 }, (_, i) => (i % 25 === 0 ? `alpha${i % 97} service${i} repair` : "plain words in a long paragraph")).join(" ");
        find(text); // warm up
        const t0 = performance.now();
        const hits = find(text);
        const ms = performance.now() - t0;
        console.log(`matcher: ${hits.length} hits in ${ms.toFixed(2)} ms`);
        expect(hits.length).toBeGreaterThan(0);
        expect(ms).toBeLessThan(16);
    });
});

import { Extension, type AnyExtension } from "@tiptap/react";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import type { Node as PmNode } from "@tiptap/pm/model";

/** One entry of `GET /seo/link-targets`. */
export type LinkTarget = { id: string; path: string; title: string; impressions: number; phrases: { text: string; kind: "keyword" | "title" | "phrase" }[] };
export type Hit = { from: number; to: number; text: string; candidates: LinkTarget[] };

const WORD = /[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu;
const KIND_RANK = { keyword: 0, title: 1, phrase: 2 } as const;
const MAX_SHOWN = 5;
const words = (s: string) => [...s.toLowerCase().matchAll(WORD)].map((m) => ({ w: m[0], start: m.index!, end: m.index! + m[0].length }));

type Entry = { words: string[]; target: LinkTarget; kind: keyof typeof KIND_RANK };

/**
 * Phrase matcher over the target index: phrases are indexed by their first word, so one pass over the
 * text's words costs about the text length, not the number of targets.
 * ponytail: exact words only (no stemming); add it if editors ask for "gutter cleaners" to match "gutter cleaning".
 */
export function buildMatcher(targets: LinkTarget[]) {
    const byFirst = new Map<string, Entry[]>();
    for (const target of targets) {
        for (const p of target.phrases) {
            const w = words(p.text).map((x) => x.w);
            if (w.length < 2) continue;
            const list = byFirst.get(w[0]) ?? [];
            list.push({ words: w, target, kind: p.kind });
            byFirst.set(w[0], list);
        }
    }
    /** Phrases found in `text`, longest at each spot; `skip` drops targets (self, already linked). */
    return function find(text: string, skip?: (t: LinkTarget) => boolean): Hit[] {
        const toks = words(text);
        const hits: Hit[] = [];
        for (let i = 0; i < toks.length; ) {
            let end = -1;
            const found: Entry[] = [];
            for (const e of byFirst.get(toks[i].w) ?? []) {
                const n = e.words.length;
                if (i + n > toks.length || skip?.(e.target)) continue;
                let ok = true;
                for (let k = 1; k < n && ok; k++) ok = toks[i + k].w === e.words[k] && /^\s+$/.test(text.slice(toks[i + k - 1].end, toks[i + k].start));
                if (!ok) continue;
                const e2 = toks[i + n - 1].end;
                if (e2 > end) { end = e2; found.length = 0; }
                if (e2 === end) found.push(e);
            }
            if (end < 0) { i++; continue; }
            const best = new Map<string, { t: LinkTarget; rank: number }>();
            for (const e of found) {
                const prev = best.get(e.target.id);
                if (!prev || KIND_RANK[e.kind] < prev.rank) best.set(e.target.id, { t: e.target, rank: KIND_RANK[e.kind] });
            }
            const candidates = [...best.values()].sort((a, b) => a.rank - b.rank || b.t.impressions - a.t.impressions || (a.t.id < b.t.id ? -1 : 1)).slice(0, MAX_SHOWN).map((x) => x.t);
            hits.push({ from: toks[i].start, to: end, text: text.slice(toks[i].start, end), candidates });
            while (i < toks.length && toks[i].start < end) i++;
        }
        return hits;
    };
}
export type Matcher = ReturnType<typeof buildMatcher>;

/** Text of a block with anything that must not be matched blanked out: existing links and non-text nodes. */
const BLANK = "\u0001";
const blockText = (node: PmNode) => {
    let s = "";
    node.forEach((c) => { s += c.isText && !c.marks.some((m) => m.type.name === "link") ? c.text : BLANK.repeat(c.nodeSize); });
    return s;
};
const NO_SUGGESTIONS = new Set(["heading", "codeBlock", "flowElement"]);

/** Every phrase in the open document that matches a target, as decoration data. Pure: it only reads the document. */
export function scanDoc(doc: PmNode, match: Matcher, o: { selfId?: string; ignored?: Set<string>; max?: number } = {}): Hit[] {
    const linked = new Set<string>();
    doc.descendants((n) => { for (const m of n.marks) if (m.type.name === "link") linked.add(String(m.attrs.href ?? "")); });
    const used = new Set<string>();
    const out: Hit[] = [];
    doc.descendants((node, pos) => {
        if (NO_SUGGESTIONS.has(node.type.name)) return false;
        if (!node.isTextblock) return true;
        for (const h of match(blockText(node), (t) => t.id === o.selfId || linked.has(t.path) || used.has(t.id))) {
            if (o.ignored?.has(h.text.toLowerCase()) || out.length >= (o.max ?? Infinity)) continue;
            h.candidates.forEach((t) => used.add(t.id));
            out.push({ ...h, from: pos + 1 + h.from, to: pos + 1 + h.to });
        }
        return false;
    });
    return out;
}

export const linkAssistKey = new PluginKey<{ deco: DecorationSet; ignored: Set<string> }>("linkAssist");
export const SCAN_DELAY_MS = 400;

/**
 * Underlines phrases that match another page. Decorations only: the document, `getHTML()` and anything saved are untouched.
 * ponytail: rescans the whole open field 400 ms after typing stops (fields are small); scan only changed blocks if one gets huge.
 */
export function createLinkAssist(o: { getMatcher: () => Matcher | null; getSelfId: () => string | undefined; getMax?: () => number | undefined; onOpen: (hit: Hit | null, view: EditorView, viaKeyboard?: boolean) => void; onHits?: (hits: Hit[], view: EditorView) => void; onHover?: (hit: Hit | null, view: EditorView) => void }): { extension: AnyExtension; rescanAll: () => void } {
    const scanners = new Set<() => void>();
    const extension = Extension.create({
        name: "linkAssist",
        addProseMirrorPlugins() {
            return [
                new Plugin({
                    key: linkAssistKey,
                    state: {
                        init: () => ({ deco: DecorationSet.empty, ignored: new Set<string>() }),
                        apply(tr, s) {
                            const m = tr.getMeta(linkAssistKey) as { hits?: Hit[]; ignore?: string } | undefined;
                            if (m?.hits) return { ...s, deco: DecorationSet.create(tr.doc, m.hits.map((h) => Decoration.inline(h.from, h.to, { class: "flow-link-assist" }, { hit: h }))) };
                            if (m?.ignore) {
                                const ignored = new Set(s.ignored).add(m.ignore);
                                return { deco: s.deco.remove(s.deco.find().filter((d) => (d.spec as { hit: Hit }).hit.text.toLowerCase() === m.ignore)), ignored };
                            }
                            return tr.docChanged ? { ...s, deco: s.deco.map(tr.mapping, tr.doc) } : s;
                        },
                    },
                    props: {
                        // Hover: the phrase under the pointer (null when it leaves); the caller delays and closes.
                        handleDOMEvents: {
                            mouseover(view, e) {
                                const el = (e.target as HTMLElement).closest?.(".flow-link-assist");
                                if (!el || !o.onHover) return false;
                                const pos = view.posAtDOM(el, 0);
                                const d = linkAssistKey.getState(view.state)?.deco.find(pos, pos + 1)[0];
                                if (d) o.onHover({ ...(d.spec as { hit: Hit }).hit, from: d.from, to: d.to }, view);
                                return false;
                            },
                            mouseout(view, e) {
                                if ((e.target as HTMLElement).closest?.(".flow-link-assist")) o.onHover?.(null, view);
                                return false;
                            },
                        },
                        decorations: (state) => linkAssistKey.getState(state)?.deco,
                        handleClick(view, pos) {
                            const d = linkAssistKey.getState(view.state)?.deco.find(pos, pos)[0];
                            o.onOpen(d ? { ...(d.spec as { hit: Hit }).hit, from: d.from, to: d.to } : null, view);
                            return false;
                        },
                        // Keyboard: Alt+Enter opens the suggestion under the caret (plain Enter stays a new line).
                        handleKeyDown(view, e) {
                            if (e.key !== "Enter" || !e.altKey) return false;
                            const { from, to } = view.state.selection;
                            const d = linkAssistKey.getState(view.state)?.deco.find(from, to).find((x) => x.from <= from && x.to >= to);
                            if (!d) return false;
                            o.onOpen({ ...(d.spec as { hit: Hit }).hit, from: d.from, to: d.to }, view, true);
                            return true;
                        },
                    },
                    view(view) {
                        let timer: ReturnType<typeof setTimeout> | undefined;
                        const scan = () => {
                            const match = o.getMatcher();
                            if (!match || view.isDestroyed) return;
                            const hits = scanDoc(view.state.doc, match, { selfId: o.getSelfId(), ignored: linkAssistKey.getState(view.state)?.ignored, max: o.getMax?.() });
                            view.dispatch(view.state.tr.setMeta(linkAssistKey, { hits }).setMeta("addToHistory", false));
                            o.onHits?.(hits, view);
                        };
                        const later = () => { clearTimeout(timer); timer = setTimeout(scan, SCAN_DELAY_MS); };
                        scanners.add(later);
                        later();
                        return {
                            // Any edit moves the text under an open suggestion: close it, then rescan.
                            update: (v, prev) => { if (!v.state.doc.eq(prev.doc)) { o.onOpen(null, v); later(); } },
                            destroy: () => { clearTimeout(timer); scanners.delete(later); o.onHits?.([], view); },
                        };
                    },
                }),
            ];
        },
    });
    return { extension, rescanAll: () => scanners.forEach((f) => f()) };
}

export const HOVER_OPEN_MS = 150;
export const HOVER_CLOSE_MS = 250;

/** Hover intent: `enter` shows after a short wait, `leave` hides after a short grace (cancelled by `keep`, e.g. the pointer reaching the popover). Leaving before the wait ends shows nothing. */
export function hoverIntent<T>(show: (t: T) => void, hide: () => void, openMs = HOVER_OPEN_MS, closeMs = HOVER_CLOSE_MS) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let shown = false;
    return {
        enter(t: T) { clearTimeout(timer); timer = setTimeout(() => { shown = true; show(t); }, openMs); },
        leave() { clearTimeout(timer); if (shown) timer = setTimeout(() => { shown = false; hide(); }, closeMs); },
        keep() { clearTimeout(timer); },
        /** Something else opened or closed it: forget the hover. */
        reset() { clearTimeout(timer); shown = false; },
    };
}

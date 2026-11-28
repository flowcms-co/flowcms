"use client";

import { createContext, useCallback, useContext, useEffect, useRef, useState } from "react";
import type { Editor } from "@tiptap/react";
import { api } from "@/lib/api";
import { usePlanIfAny } from "@/components/providers/LicenseProvider";
import { buildMatcher, createLinkAssist, linkAssistKey, type Hit, type LinkTarget, type Matcher } from "@/lib/linkAssist";

/** The entry being edited, so a page never suggests a link to itself. */
export const LinkAssistContext = createContext<{ selfId?: string }>({});

// ponytail: one fetch per five minutes per tab; the browser revalidates by ETag.
type Loaded = { targets: LinkTarget[]; maxLinks: number };
let cache: { at: number; p: Promise<Loaded> } | null = null;
const loadTargets = () => {
    if (!cache || Date.now() - cache.at > 5 * 60_000) {
        const p = api<Loaded>("/seo/link-targets").catch(() => { cache = null; return { targets: [], maxLinks: 5 } as Loaded; });
        cache = { at: Date.now(), p };
    }
    return cache.p;
};

type Open = { hit: Hit; x: number; y: number; viaKeyboard?: boolean };

/** Link Assist for one rich text editor: add `extension` to its extensions, render `<LinkAssistPopover>` beside it. Inert without the `link_assist` licence. */
export function useLinkAssist() {
    const licensed = usePlanIfAny()?.has("link_assist") ?? false;
    const { selfId } = useContext(LinkAssistContext);
    const matcher = useRef<Matcher | null>(null);
    const max = useRef<number | undefined>(undefined);
    const self = useRef(selfId);
    useEffect(() => { self.current = selfId; }, [selfId]);
    const [open, setOpen] = useState<Open | null>(null);
    // Built once; its callbacks read the refs later (when the editor calls them), never during render.
    // eslint-disable-next-line react-hooks/refs -- the rule cannot see that these closures run after render.
    const [la] = useState(() => createLinkAssist({
            getMatcher: () => matcher.current,
            getSelfId: () => self.current,
            // ponytail: the density cap counts per rich text field, not per whole page; sum across fields if that is too loose.
            getMax: () => max.current,
            onOpen: (hit, view, viaKeyboard) => {
                if (!hit) return setOpen(null);
                const c = view.coordsAtPos(hit.from);
                setOpen({ hit, x: c.left, y: c.bottom + 4, viaKeyboard });
            },
        }),
    );
    useEffect(() => {
        if (!licensed) return;
        let off = false;
        loadTargets().then(({ targets, maxLinks }) => {
            if (off || !targets.length) return;
            max.current = maxLinks;
            matcher.current = buildMatcher(targets);
            la.rescanAll();
        });
        return () => { off = true; };
    }, [licensed, la]);
    const close = useCallback(() => setOpen(null), []);
    return { extension: la.extension, open, close };
}

/** Up to 5 ranked targets for the clicked phrase: Insert writes the link with the routed path; "Ignore here" hides the phrase in this field. */
export function LinkAssistPopover({ editor, open, close }: { editor: Editor; open: Open | null; close: () => void }) {
    const box = useRef<HTMLDivElement>(null);
    useEffect(() => {
        if (!open) return;
        const onKey = (e: KeyboardEvent) => {
            if (e.key !== "Escape") return;
            close();
            editor.commands.focus();
        };
        // A click anywhere but the popover closes it (a click on an underline then opens that one).
        const onDown = (e: MouseEvent) => { if (!box.current?.contains(e.target as Node)) close(); };
        window.addEventListener("keydown", onKey);
        document.addEventListener("mousedown", onDown);
        return () => {
            window.removeEventListener("keydown", onKey);
            document.removeEventListener("mousedown", onDown);
        };
    }, [open, close, editor]);
    // Opened from the keyboard: put focus on the first Insert so Tab and Enter work.
    useEffect(() => {
        if (open?.viaKeyboard) box.current?.querySelector<HTMLButtonElement>("button")?.focus();
    }, [open]);
    if (!open) return null;
    const { hit } = open;
    const insert = (t: LinkTarget) => {
        editor.chain().setTextSelection({ from: hit.from, to: hit.to }).setLink({ href: t.path }).focus().run();
        close();
    };
    const ignore = () => {
        editor.view.dispatch(editor.state.tr.setMeta(linkAssistKey, { ignore: hit.text.toLowerCase() }));
        close();
    };
    return (
        <div ref={box} role="dialog" aria-label={`Link “${hit.text}”`} style={{ left: open.x, top: open.y }} className="fixed z-50 w-72 rounded-2xl border border-grey-light bg-white p-2 shadow-[0_0.75rem_2rem_rgba(26,26,46,0.16)] dark:border-grey-light/10 dark:bg-dark-2">
            <p className="px-2 pb-1 text-caption-2 text-grey">Link “{hit.text}” to</p>
            <ul className="flex flex-col">
                {hit.candidates.map((t) => (
                    <li key={t.id} className="flex items-center justify-between gap-2 rounded-xl px-2 py-1.5 hover:bg-lavender-mist dark:hover:bg-dark-3">
                        <span className="min-w-0">
                            <span className="block truncate text-body-sm text-black dark:text-white">{t.title}</span>
                            <span className="block truncate text-caption-2 text-grey">{t.path}</span>
                        </span>
                        <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => insert(t)} className="btn-primary btn-sm shrink-0">Insert</button>
                    </li>
                ))}
            </ul>
            <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={ignore} className="mt-1 w-full rounded-xl px-2 py-1.5 text-left text-caption-1 text-grey hover:bg-lavender-mist dark:hover:bg-dark-3">Ignore here</button>
        </div>
    );
}

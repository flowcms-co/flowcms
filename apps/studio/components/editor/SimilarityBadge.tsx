"use client";

import { useEffect, useRef, useState } from "react";
import { api } from "@/lib/api";
import { BAND_STYLE, badgeLine, pct, type PageView } from "@/lib/similarity";

/**
 * "37% shared with its cluster · closest: Lodi, CA 64%" for a page in a cluster. The
 * number is a live check of the open draft against the cluster's other pages, so
 * rewriting a flagged section lowers it without a rescan. The closest page and the
 * shared passages arrive only with similarity_meter.
 */
const SimilarityBadge = ({ entryId, getDraft, tick, scope = "" }: { entryId: string; getDraft: () => Record<string, unknown>; tick: unknown; scope?: string }) => {
    const [view, setView] = useState<PageView | null>(null);
    // A page outside every cluster answers null; stay quiet until its type or slug (`scope`) changes, instead of posting on every pause in typing.
    const outside = useRef<string | null>(null);

    useEffect(() => {
        if (outside.current === `${entryId}:${scope}`) return;
        let off = false;
        // ponytail: one check per pause in typing; the server keeps the cluster's pages for 30 s.
        const t = setTimeout(() => {
            api<PageView | null>(`/seo/similarity/page/${entryId}/check`, { method: "POST", body: JSON.stringify({ data: getDraft() }) })
                .then((v) => {
                    if (off) return;
                    outside.current = v === null ? `${entryId}:${scope}` : null;
                    setView(v);
                })
                .catch(() => !off && setView(null));
        }, 700);
        return () => {
            off = true;
            clearTimeout(t);
        };
    }, [entryId, getDraft, tick, scope]);

    if (!view) return null;
    const band = view.band ? BAND_STYLE[view.band] : null;
    return (
        <div data-testid="similarity-badge" className="flex flex-col gap-2 rounded-2xl border border-grey-light p-3 dark:border-grey-light/10">
            <div className="flex items-center justify-between gap-2">
                <span className="text-caption-1 font-semibold text-black dark:text-white">{view.label}</span>
                {band && <span data-band={view.band} className={`rounded-pill px-2 py-0.5 text-[0.6875rem] font-bold ${band.chip}`}>{band.label}</span>}
            </div>
            <p className="text-body-sm text-black dark:text-white">{badgeLine(view)}</p>
            <p className="text-caption-2 text-grey">
                {view.stored != null && Math.round(view.stored * 100) !== Math.round(view.percent * 100) ? `Last scan: ${pct(view.stored)}. ` : ""}
                Compared with {view.siblings}{view.sampled ? ` of ${view.pages - 1}` : ""} other page{view.siblings === 1 ? "" : "s"}.
            </p>
            {view.passages && view.passages.length > 0 && (
                <details>
                    <summary className="cursor-pointer text-caption-2 font-semibold text-primary">Shared passages ({view.passages.length})</summary>
                    <ul className="mt-1.5 flex flex-col gap-1">
                        {view.passages.map((p) => (
                            <li key={p.text} className="rounded-lg bg-warning/10 px-2 py-1 text-caption-2 text-black dark:text-white">
                                &ldquo;{p.text}&rdquo; <span className="text-grey">on {p.count} page{p.count === 1 ? "" : "s"}</span>
                            </li>
                        ))}
                    </ul>
                </details>
            )}
        </div>
    );
};

export default SimilarityBadge;

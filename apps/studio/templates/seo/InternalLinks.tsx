"use client";

import { useEffect, useMemo, useState } from "react";
import { coverageNote } from "@/lib/seoDash";
import Card from "@/components/ui/Card";
import Icon from "@/components/ui/Icon";
import { api } from "@/lib/api";
import { usePlanIfAny } from "@/components/providers/LicenseProvider";
import { aiErrorMessage, extractJson, runAi, useAiProviders } from "@/lib/useAi";

type Kind = "phrase" | "hub" | "to-hub" | "sibling";
type Candidate = { targetId: string; targetTitle: string; targetUrl: string; kind: Kind };
type Opp = Candidate & {
    sourceId: string;
    sourceTitle: string;
    /** Empty for a structural link the page has no phrase for: the link is added by hand. */
    anchor: string;
    snippet: string;
    candidates: Candidate[];
};
type Orphan = { id: string; path: string; title: string };
type ScanResult = { opportunities: Opp[]; orphans?: Orphan[]; unchecked?: number; pages: number; total?: number };

const KIND_LABEL: Record<Kind, string> = { phrase: "Mention", hub: "Hub to page", "to-hub": "Page to hub", sibling: "Same place, other service" };

const keyOf = (o: Opp) => `${o.sourceId}|${o.targetId}|${o.anchor.toLowerCase()}`;

const AI_SYSTEM =
    "You review internal-linking opportunities for a website. Each item links a phrase found on one page to another page about that topic. " +
    "Keep only the ones where the link is genuinely relevant and the anchor reads naturally; drop generic or forced matches. " +
    'Respond with ONLY JSON (no prose, no code fences): {"keep": number[]} listing the indexes (0-based) to keep, best first.';

/**
 * Internal links — scans the workspace's published entries and surfaces where one
 * page mentions another page's topic without linking to it. Deterministic
 * phrase-matching by default; "Refine with AI" re-ranks. "Add link" edits the
 * source entry's body (one click) through the normal versioned update path.
 */
const InternalLinks = () => {
    const { hasProvider } = useAiProviders();
    // Bulk apply (one draft save per page) is part of Link Assist.
    const bulk = usePlanIfAny()?.has("link_assist") ?? false;
    const [pick, setPick] = useState<Record<string, number>>({});
    const [data, setData] = useState<ScanResult | null>(null);
    const [loaded, setLoaded] = useState(false);
    const [scanning, setScanning] = useState(false);
    const [applied, setApplied] = useState<Set<string>>(new Set());
    const [busyKey, setBusyKey] = useState<string | null>(null);
    const [applyingAll, setApplyingAll] = useState(false);
    const [aiBusy, setAiBusy] = useState(false);
    const [refined, setRefined] = useState(false);
    const [error, setError] = useState("");

    const scan = async () => {
        setScanning(true);
        setError("");
        try {
            const d = await api<ScanResult>("/seo/internal-links");
            setData(d);
            setApplied(new Set());
            setRefined(false);
        } catch {
            setError("Couldn't scan your content. Please try again.");
        } finally {
            setScanning(false);
            setLoaded(true);
        }
    };
    useEffect(() => {
        // eslint-disable-next-line react-hooks/set-state-in-effect
        void scan();
    }, []);

    const opps = useMemo(() => data?.opportunities ?? [], [data]);

    const target = (o: Opp): Candidate => o.candidates?.[pick[keyOf(o)] ?? 0] ?? o;

    const applyOne = async (o: Opp) => {
        const k = keyOf(o);
        if (applied.has(k)) return;
        setBusyKey(k);
        setError("");
        try {
            await api("/seo/internal-links/apply", {
                method: "POST",
                body: JSON.stringify({ sourceId: o.sourceId, targetId: target(o).targetId, anchor: o.anchor }),
            });
            setApplied((p) => new Set(p).add(k));
        } catch (e) {
            setError(e instanceof Error ? e.message : "Couldn't add that link.");
        } finally {
            setBusyKey(null);
        }
    };

    const applyAll = async () => {
        setApplyingAll(true);
        const todo = opps.filter((o) => o.anchor && !applied.has(keyOf(o)));
        if (!bulk) {
            for (const o of todo) await applyOne(o);
        } else {
            // One request, one draft save, per page.
            const bySource = new Map<string, Opp[]>();
            for (const o of todo) bySource.set(o.sourceId, [...(bySource.get(o.sourceId) ?? []), o]);
            setError("");
            for (const group of bySource.values()) {
                try {
                    const r = await api<{ failed: { targetId: string; anchor: string }[] }>("/seo/internal-links/apply-many", {
                        method: "POST",
                        body: JSON.stringify({ sourceId: group[0].sourceId, links: group.map((o) => ({ targetId: target(o).targetId, anchor: o.anchor })) }),
                    });
                    const bad = new Set(r.failed.map((f) => `${f.targetId}|${f.anchor}`));
                    setApplied((p) => { const n = new Set(p); for (const o of group) if (!bad.has(`${target(o).targetId}|${o.anchor}`)) n.add(keyOf(o)); return n; });
                } catch (e) {
                    setError(e instanceof Error ? e.message : "Couldn't add those links.");
                }
            }
        }
        setApplyingAll(false);
    };

    const refineWithAi = async () => {
        if (!opps.length) return;
        setAiBusy(true);
        setError("");
        try {
            const list = opps
                .map((o, i) => `${i}. On "${o.sourceTitle}", link "${o.anchor}" to "${o.targetTitle}"`)
                .join("\n");
            const res = await runAi({ feature: "ai.links", system: AI_SYSTEM, prompt: list, maxTokens: 500 });
            const parsed = extractJson<{ keep: number[] }>(res.text);
            const order = parsed && Array.isArray(parsed.keep) ? parsed.keep.filter((i) => i >= 0 && i < opps.length) : [];
            const kept = order.map((i) => opps[i]);
            if (kept.length) {
                setData({ opportunities: kept, orphans: data?.orphans, unchecked: data?.unchecked, pages: data?.pages ?? 0, total: data?.total });
                setRefined(true);
            }
        } catch (e) {
            setError(aiErrorMessage(e));
        } finally {
            setAiBusy(false);
        }
    };

    // Group opportunities by their source page.
    const groups = useMemo(() => {
        const m = new Map<string, { title: string; items: Opp[] }>();
        for (const o of opps) {
            const g = m.get(o.sourceId) ?? { title: o.sourceTitle, items: [] };
            g.items.push(o);
            m.set(o.sourceId, g);
        }
        return [...m.values()];
    }, [opps]);

    const remaining = opps.filter((o) => o.anchor && !applied.has(keyOf(o))).length;

    return (
        <div className="flex flex-col gap-6">
            <Card className="flex flex-col gap-4 sm:flex-row sm:items-center">
                <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-primary/10">
                    <Icon className="h-6 w-6 fill-primary dark:fill-lilac" name="compass" />
                </span>
                <div className="grow">
                    <h2 className="text-h5 text-black dark:text-white">Link opportunities</h2>
                    <p className="text-caption-2 text-grey">
                        Phrases that name another page, and hubs and sub-pages that do not link each other. &ldquo;Add link&rdquo; edits the page and saves a version.
                    </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                    {hasProvider && opps.length > 0 && (
                        <button type="button" onClick={() => void refineWithAi()} disabled={aiBusy} className="btn-secondary h-10 px-4 disabled:opacity-60">
                            <Icon className="h-4 w-4 fill-primary dark:fill-lilac" name="sparkles" />
                            {aiBusy ? "Refining…" : "Refine with AI"}
                        </button>
                    )}
                    <button type="button" onClick={() => void scan()} disabled={scanning} className="btn-secondary h-10 px-4 disabled:opacity-60">
                        {scanning ? "Scanning…" : "Rescan"}
                    </button>
                    {remaining > 0 && (
                        <button type="button" onClick={() => void applyAll()} disabled={applyingAll} className="btn-primary h-10 px-4 disabled:opacity-60">
                            {applyingAll ? "Adding…" : `Add all (${remaining})`}
                        </button>
                    )}
                </div>
            </Card>

            {error && (
                <Card className="!border !border-error/20 !p-4">
                    <p className="text-body-sm text-error">{error}</p>
                </Card>
            )}

            {!loaded || scanning ? (
                <Card className="!p-10 text-center text-grey">Scanning your published pages…</Card>
            ) : opps.length === 0 ? (
                <Card className="!p-10 text-center">
                    <span className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-success/10">
                        <Icon className="h-6 w-6 fill-success" name="check" />
                    </span>
                    <h3 className="text-h6 text-black dark:text-white">No new linking opportunities</h3>
                    <p className="mx-auto mt-1 max-w-md text-caption-2 text-grey">
                        We scanned {data?.pages ?? 0}{(data?.total ?? 0) > (data?.pages ?? 0) ? ` of ${data?.total}` : ""} published page{(data?.total ?? data?.pages ?? 0) === 1 ? "" : "s"} and found no
                        unlinked mentions between them.{" "}
                        {(data?.total ?? 0) > (data?.pages ?? 0) ? "The rest were not checked, so this is not a result for the whole site." : "Publish more related content, then rescan."}
                    </p>
                </Card>
            ) : (
                <>
                    {coverageNote("Internal links", data ? { checked: data.pages, total: data.total ?? data.pages } : null) && (
                        <p className="text-caption-2 text-grey">{coverageNote("Internal links", { checked: data!.pages, total: data!.total ?? data!.pages })}</p>
                    )}
                    {refined && <p className="text-caption-2 text-grey">Refined with AI — showing the most relevant matches first.</p>}
                    {(data?.unchecked ?? 0) > 0 && (
                        <p className="text-caption-2 text-grey">{data!.unchecked} pages not checked: their site layout links are unknown. They are checked once the site crawl has read them.</p>
                    )}
                    {(data?.orphans?.length ?? 0) > 0 && (
                        <Card className="!p-5">
                            <h3 className="text-title text-black dark:text-white">Orphan pages ({data!.orphans!.length})</h3>
                            <p className="mb-2 text-caption-2 text-grey">Indexable pages no other page links to in its text, and the site navigation does not either.</p>
                            <ul className="flex flex-col gap-1 text-body-sm">
                                {data!.orphans!.slice(0, 50).map((o) => (
                                    <li key={o.id} className="flex gap-2"><span className="font-semibold text-black dark:text-white">{o.title}</span><span className="text-caption-2 text-grey">{o.path}</span></li>
                                ))}
                            </ul>
                        </Card>
                    )}
                    {groups.map((g) => (
                        <Card key={g.title} className="overflow-hidden !p-0">
                            <div className="flex items-center gap-2 border-b border-grey-light px-5 py-3.5 dark:border-grey-light/10">
                                <Icon className="h-4 w-4 fill-grey" name="document" />
                                <span className="truncate text-title text-black dark:text-white">{g.title}</span>
                                <span className="shrink-0 text-caption-2 text-grey">
                                    · {g.items.length} {g.items.length === 1 ? "opportunity" : "opportunities"}
                                </span>
                            </div>
                            <ul className="divide-y divide-grey-light dark:divide-grey-light/10">
                                {g.items.map((o) => {
                                    const k = keyOf(o);
                                    const done = applied.has(k);
                                    return (
                                        <li key={k} className="flex flex-col gap-3 px-5 py-4 sm:flex-row sm:items-center">
                                            <div className="min-w-0 grow">
                                                <div className="flex flex-wrap items-center gap-1.5 text-body-sm">
                                                    <span className="text-grey">Link</span>
                                                    {o.anchor ? (
                                                        <span className="rounded-md bg-lavender-mist px-1.5 py-0.5 font-semibold text-purple-700 dark:bg-dark-3 dark:text-lilac">
                                                            {o.anchor}
                                                        </span>
                                                    ) : (
                                                        <span className="text-grey">to add by hand</span>
                                                    )}
                                                    <Icon className="h-3.5 w-3.5 fill-grey" name="arrow-right" />
                                                    {o.candidates?.length > 1 ? (
                                                        <select
                                                            aria-label="Link target"
                                                            value={pick[k] ?? 0}
                                                            onChange={(e) => setPick((p) => ({ ...p, [k]: Number(e.target.value) }))}
                                                            className="max-w-[16rem] truncate rounded-md bg-transparent font-semibold text-black dark:text-white"
                                                        >
                                                            {o.candidates.map((c, i) => <option key={c.targetId} value={i}>{c.targetTitle}</option>)}
                                                        </select>
                                                    ) : (
                                                        <span className="truncate font-semibold text-black dark:text-white">{o.targetTitle}</span>
                                                    )}
                                                    <span className="text-caption-2 text-grey">{target(o).targetUrl}</span>
                                                    <span className="rounded-md bg-grey-light/60 px-1.5 py-0.5 text-caption-2 text-grey dark:bg-dark-3">{KIND_LABEL[o.kind]}</span>
                                                </div>
                                                <p className="mt-1 line-clamp-1 text-caption-2 text-grey">{o.snippet}</p>
                                            </div>
                                            {!o.anchor ? (
                                                <span className="shrink-0 text-caption-2 text-grey">Add the link in the page editor</span>
                                            ) : done ? (
                                                <span className="inline-flex shrink-0 items-center gap-1.5 text-caption-1 font-semibold text-[#0a7a5f] dark:text-success">
                                                    <Icon className="h-4 w-4 fill-[#0a7a5f] dark:fill-success" name="check" />
                                                    Linked
                                                </span>
                                            ) : (
                                                <button
                                                    type="button"
                                                    onClick={() => void applyOne(o)}
                                                    disabled={busyKey === k}
                                                    className="btn-secondary h-9 shrink-0 px-3.5 text-caption-1 disabled:opacity-60"
                                                >
                                                    {busyKey === k ? "Adding…" : "Add link"}
                                                </button>
                                            )}
                                        </li>
                                    );
                                })}
                            </ul>
                        </Card>
                    ))}
                </>
            )}
        </div>
    );
};

export default InternalLinks;

"use client";

import { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { coverageNote } from "@/lib/seoDash";
import Card from "@/components/ui/Card";
import Icon from "@/components/ui/Icon";
import { api } from "@/lib/api";
import { confirm } from "@/components/providers/ConfirmProvider";
import { usePlanIfAny } from "@/components/providers/LicenseProvider";
import { aiErrorMessage, extractJson, runAi, useAiProviders } from "@/lib/useAi";
import { useTimeZone } from "@/components/providers/TimeZoneProvider";
import { formatDateTimeYear } from "@/lib/format";

type Kind = "phrase" | "hub" | "to-hub" | "sibling";
type Candidate = { targetId: string; targetTitle: string; targetUrl: string; kind: Kind };
type Opp = Candidate & {
    sourceId: string;
    sourceTitle: string;
    sourcePath?: string;
    /** Empty for a structural link the page has no phrase for: the link is added by hand. */
    anchor: string;
    snippet: string;
    candidates: Candidate[];
};
type Orphan = { id: string; path: string; title: string };
type Hidden = { sourceId: string; sourceTitle: string; sourcePath: string; targetId: string; targetTitle: string; targetUrl: string; anchor: string };
type ScanResult = { opportunities: Opp[]; orphans?: Orphan[]; unchecked?: number; pages: number; total?: number; hidden?: Hidden[]; siteUrl?: string | null; scannedAt?: string };

const KIND_LABEL: Record<Kind, string> = { phrase: "Mention", hub: "Hub to page", "to-hub": "Page to hub", sibling: "Same place, other service" };

const keyOf = (o: Opp) => `${o.sourceId}|${o.targetId}|${o.anchor.toLowerCase()}`;
const editorHref = (id: string) => `/content/editor?id=${id}`;
const liveUrl = (site: string | null | undefined, path: string) => (site && /^https?:\/\//i.test(site) ? site.replace(/\/+$/, "") + path : "");

/** The snippet with the phrase picked out. */
const Highlight = ({ text, phrase }: { text: string; phrase: string }) => {
    const i = phrase ? text.toLowerCase().indexOf(phrase.toLowerCase()) : -1;
    if (i < 0) return <>{text}</>;
    return (
        <>
            {text.slice(0, i)}
            <mark className="rounded bg-lavender-mist px-0.5 font-semibold text-purple-700 dark:bg-dark-3 dark:text-lilac">{text.slice(i, i + phrase.length)}</mark>
            {text.slice(i + phrase.length)}
        </>
    );
};

/** Over this many links in one go, Apply all and Apply selected ask first. */
const CONFIRM_OVER = 10;
/** Anchored rows sent to the AI at once; the rest keep their place. */
const AI_ROWS = 60;

const AI_SYSTEM =
    "You review internal-linking opportunities for a website. Each item links a phrase found on one page to another page about that topic. " +
    "Keep only the ones where the link is genuinely relevant and the anchor reads naturally; drop generic or forced matches. " +
    'Respond with ONLY JSON (no prose, no code fences): {"keep": number[]} listing the indexes (0-based) to keep, best first.';

/**
 * Internal links: the one place to review link opportunities. Rows are grouped by source page; every apply
 * (one, selected, all) saves a DRAFT of the page, so nothing goes live until it is published from the editor.
 * Single apply is Community; selecting many, apply all, dismiss and the weekly email are Link Assist (Enterprise).
 */
const InternalLinks = () => {
    const tz = useTimeZone();
    const { hasProvider } = useAiProviders();
    const bulk = usePlanIfAny()?.has("link_assist") ?? false;
    const fromDigest = useSearchParams()?.get("from") === "digest";
    const [pick, setPick] = useState<Record<string, number>>({});
    const [data, setData] = useState<ScanResult | null>(null);
    const [loaded, setLoaded] = useState(false);
    const [scanning, setScanning] = useState(false);
    const [applied, setApplied] = useState<Set<string>>(new Set());
    const [selected, setSelected] = useState<Set<string>>(new Set());
    const [busyKey, setBusyKey] = useState<string | null>(null);
    const [bulkBusy, setBulkBusy] = useState(false);
    const [showHidden, setShowHidden] = useState(false);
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
            setSelected(new Set());
            setPick({});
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
    const hidden = data?.hidden ?? [];
    const target = (o: Opp): Candidate => o.candidates?.[pick[keyOf(o)] ?? 0] ?? o;
    const open = (o: Opp) => o.anchor && !applied.has(keyOf(o));

    const markApplied = (os: Opp[]) => {
        setApplied((p) => new Set([...p, ...os.map(keyOf)]));
        setSelected((p) => { const n = new Set(p); for (const o of os) n.delete(keyOf(o)); return n; });
    };

    const applyOne = async (o: Opp) => {
        const k = keyOf(o);
        if (applied.has(k)) return;
        setBusyKey(k);
        setError("");
        try {
            await api("/seo/internal-links/apply", { method: "POST", body: JSON.stringify({ sourceId: o.sourceId, targetId: target(o).targetId, anchor: o.anchor }) });
            markApplied([o]);
        } catch (e) {
            setError(e instanceof Error ? e.message : "Couldn't add that link.");
        } finally {
            setBusyKey(null);
        }
    };

    /** Many links: one request and one draft save per page. */
    const applyMany = async (list: Opp[]) => {
        setBulkBusy(true);
        setError("");
        const bySource = new Map<string, Opp[]>();
        for (const o of list) bySource.set(o.sourceId, [...(bySource.get(o.sourceId) ?? []), o]);
        // Every page that failed stays named: one later error must not hide an earlier "page changed".
        const failures: string[] = [];
        for (const group of bySource.values()) {
            try {
                const r = await api<{ failed: { targetId: string; anchor: string }[] }>("/seo/internal-links/apply-many", {
                    method: "POST",
                    body: JSON.stringify({ sourceId: group[0].sourceId, links: group.map((o) => ({ targetId: target(o).targetId, anchor: o.anchor })) }),
                });
                const bad = new Set(r.failed.map((f) => `${f.targetId}|${f.anchor}`));
                markApplied(group.filter((o) => !bad.has(`${target(o).targetId}|${o.anchor}`)));
            } catch (e) {
                failures.push(`${group[0].sourceTitle}: ${e instanceof Error ? e.message : "Couldn't add those links."}`);
                setError(failures.join(" "));
            }
        }
        setBulkBusy(false);
    };

    /** Apply all / Apply selected: a long list saves drafts on many pages, so it asks first with the counts. */
    const applyChecked = async (list: Opp[]) => {
        if (list.length > CONFIRM_OVER) {
            const pages = new Set(list.map((o) => o.sourceId)).size;
            const ok = await confirm({
                title: `Add ${list.length} links?`,
                message: `This adds ${list.length} links across ${pages} page${pages === 1 ? "" : "s"} and saves a draft of each. Nothing goes live until you publish the pages.`,
                confirmLabel: `Add ${list.length} links`,
            });
            if (!ok) return;
        }
        await applyMany(list);
    };

    const dismiss = async (o: Opp) => {
        const t = target(o);
        setBusyKey(keyOf(o));
        setError("");
        try {
            await api("/seo/internal-links/dismiss", { method: "POST", body: JSON.stringify({ sourceId: o.sourceId, targetId: t.targetId }) });
            const h: Hidden = { sourceId: o.sourceId, sourceTitle: o.sourceTitle, sourcePath: o.sourcePath ?? "", targetId: t.targetId, targetTitle: t.targetTitle, targetUrl: t.targetUrl, anchor: o.anchor };
            setData((d) => {
                if (!d) return d;
                const left = o.candidates.filter((c) => c.targetId !== t.targetId);
                const next = d.opportunities.flatMap((x) => (x !== o ? [x] : left.length ? [{ ...x, ...left[0], candidates: left }] : []));
                return { ...d, opportunities: next, hidden: [...(d.hidden ?? []), h] };
            });
            setPick((p) => { const n = { ...p }; delete n[keyOf(o)]; return n; });
            setSelected((p) => { const n = new Set(p); n.delete(keyOf(o)); return n; });
        } catch (e) {
            setError(e instanceof Error ? e.message : "Couldn't dismiss that link.");
        } finally {
            setBusyKey(null);
        }
    };

    const restore = async (h: Hidden) => {
        setError("");
        try {
            await api("/seo/internal-links/restore", { method: "POST", body: JSON.stringify({ sourceId: h.sourceId, targetId: h.targetId }) });
            await scan();
        } catch (e) {
            setError(e instanceof Error ? e.message : "Couldn't restore that link.");
        }
    };

    const refineWithAi = async () => {
        // Only rows with a phrase are judged, and only the first AI_ROWS of them (the list fits one prompt).
        // Structural rows (added by hand) and the rows past the cap are kept, after the ones the AI chose.
        const anchored = opps.filter((o) => o.anchor);
        if (!anchored.length) return;
        const sample = anchored.slice(0, AI_ROWS);
        setAiBusy(true);
        setError("");
        try {
            const list = sample.map((o, i) => `${i}. On "${o.sourceTitle}", link "${o.anchor}" to "${o.targetTitle}"`).join("\n");
            const res = await runAi({ feature: "ai.links", system: AI_SYSTEM, prompt: list, maxTokens: 500 });
            const parsed = extractJson<{ keep: number[] }>(res.text);
            const order = parsed && Array.isArray(parsed.keep) ? [...new Set(parsed.keep.filter((i) => Number.isInteger(i) && i >= 0 && i < sample.length))] : [];
            const kept = order.map((i) => sample[i]);
            if (kept.length) {
                setData((d) => (d ? { ...d, opportunities: [...kept, ...anchored.slice(AI_ROWS), ...opps.filter((o) => !o.anchor)] } : d));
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
        const m = new Map<string, { id: string; title: string; path: string; items: Opp[] }>();
        for (const o of opps) {
            const g = m.get(o.sourceId) ?? { id: o.sourceId, title: o.sourceTitle, path: o.sourcePath ?? "", items: [] };
            g.items.push(o);
            m.set(o.sourceId, g);
        }
        return [...m.values()];
    }, [opps]);

    const openAnchored = opps.filter(open);
    const selectedOpps = openAnchored.filter((o) => selected.has(keyOf(o)));
    const pagesAffected = new Set(opps.map((o) => o.sourceId)).size;
    const anyApplied = applied.size > 0;
    const stat = (n: number | string, label: string) => (
        <div className="min-w-[5.5rem]">
            <div className="text-h5 text-black dark:text-white">{n}</div>
            <div className="text-caption-2 text-grey">{label}</div>
        </div>
    );

    return (
        <div className="flex min-w-0 flex-col gap-6">
            {fromDigest && <p className="rounded-xl bg-lavender-mist px-4 py-2.5 text-body-sm text-purple-700 dark:bg-dark-3 dark:text-lilac">From your weekly email</p>}
            <Card className="flex flex-col gap-4">
                <div className="flex flex-col gap-4 sm:flex-row sm:items-center">
                    <span className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-primary/10">
                        <Icon className="h-6 w-6 fill-primary dark:fill-lilac" name="compass" />
                    </span>
                    <div className="min-w-0 grow">
                        <h2 className="text-h5 text-black dark:text-white">Link opportunities</h2>
                        <p className="text-caption-2 text-grey">
                            Phrases that name another page, and hubs and sub-pages that do not link each other. Applying a link saves a draft of the page; nothing goes live until you publish it.
                        </p>
                    </div>
                </div>
                <div className="flex flex-wrap gap-x-6 gap-y-3">
                    {stat(openAnchored.length + opps.filter((o) => !o.anchor).length, "open")}
                    {stat(pagesAffected, "pages affected")}
                    {stat(data?.orphans?.length ?? 0, "orphans")}
                    {stat(data?.unchecked ?? 0, "not checked")}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                    {data?.scannedAt && <span className="mr-auto text-caption-2 text-grey">Last scan {formatDateTimeYear(data.scannedAt, tz)}</span>}
                    {hasProvider && opps.some((o) => o.anchor) && (
                        <button type="button" onClick={() => void refineWithAi()} disabled={aiBusy} className="btn-secondary h-10 px-4 disabled:opacity-60">
                            <Icon className="h-4 w-4 fill-primary dark:fill-lilac" name="sparkles" />
                            {aiBusy ? "Refining…" : "Refine with AI"}
                        </button>
                    )}
                    <button type="button" onClick={() => void scan()} disabled={scanning} className="btn-secondary h-10 px-4 disabled:opacity-60">
                        {scanning ? "Scanning…" : "Rescan"}
                    </button>
                    {bulk && (
                        <>
                            <button type="button" onClick={() => void applyChecked(selectedOpps)} disabled={bulkBusy || selectedOpps.length === 0} className="btn-secondary h-10 px-4 disabled:opacity-60">
                                Apply selected ({selectedOpps.length})
                            </button>
                            <button type="button" onClick={() => void applyChecked(openAnchored)} disabled={bulkBusy || openAnchored.length === 0} className="btn-primary h-10 px-4 disabled:opacity-60">
                                {bulkBusy ? "Applying…" : "Apply all"}
                            </button>
                        </>
                    )}
                </div>
                {!bulk && (
                    <p className="text-caption-2 text-grey">
                        Selecting several links, Apply all, Dismiss and the weekly email of opportunities are part of Link Assist (Enterprise).{" "}
                        <Link href="/settings/plan" className="text-primary hover:opacity-70">See plans</Link>
                    </p>
                )}
            </Card>

            {error && (
                <Card className="!border !border-error/20 !p-4">
                    <p className="text-body-sm text-error">{error}</p>
                </Card>
            )}
            {anyApplied && (
                <p className="rounded-xl bg-success/10 px-4 py-2.5 text-body-sm text-[#0a7a5f] dark:text-success">
                    Saved as drafts. The links go live only when you publish each page from its editor.
                </p>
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
                    {groups.map((g) => {
                        const live = liveUrl(data?.siteUrl, g.path);
                        return (
                            <Card key={g.id} className="overflow-hidden !p-0">
                                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 border-b border-grey-light px-4 py-3.5 sm:px-5 dark:border-grey-light/10">
                                    <Icon className="h-4 w-4 shrink-0 fill-grey" name="document" />
                                    <span className="min-w-0 break-words text-title text-black dark:text-white">{g.title}</span>
                                    <span className="break-all text-caption-2 text-grey">{g.path}</span>
                                    <span className="text-caption-2 text-grey">· {g.items.length} {g.items.length === 1 ? "opportunity" : "opportunities"}</span>
                                    <span className="ml-auto flex gap-3 text-caption-1">
                                        {live && <a href={live} target="_blank" rel="noreferrer" className="text-primary hover:opacity-70">View live</a>}
                                        <Link href={editorHref(g.id)} className="text-primary hover:opacity-70">Open editor</Link>
                                    </span>
                                </div>
                                <ul className="divide-y divide-grey-light dark:divide-grey-light/10">
                                    {g.items.map((o) => {
                                        const k = keyOf(o);
                                        const done = applied.has(k);
                                        const t = target(o);
                                        const tLive = liveUrl(data?.siteUrl, t.targetUrl);
                                        return (
                                            <li key={k} className="flex flex-col gap-3 px-4 py-4 sm:flex-row sm:items-start sm:px-5">
                                                {bulk && o.anchor && !done && (
                                                    <input
                                                        type="checkbox"
                                                        aria-label={`Select link to ${t.targetTitle} on ${o.sourceTitle}`}
                                                        checked={selected.has(k)}
                                                        onChange={(e) => setSelected((p) => { const n = new Set(p); if (e.target.checked) n.add(k); else n.delete(k); return n; })}
                                                        className="mt-1 h-4 w-4 shrink-0 self-start"
                                                    />
                                                )}
                                                <div className="min-w-0 grow">
                                                    {o.anchor ? (
                                                        <p className="break-words text-body-sm text-black dark:text-white"><Highlight text={o.snippet} phrase={o.anchor} /></p>
                                                    ) : (
                                                        <p className="text-body-sm text-grey">Add by hand: this page has no phrase for this link.</p>
                                                    )}
                                                    <div className="mt-1.5 flex flex-wrap items-center gap-x-1.5 gap-y-1 text-body-sm">
                                                        <Icon className="h-3.5 w-3.5 shrink-0 fill-grey" name="arrow-right" />
                                                        {o.candidates?.length > 1 ? (
                                                            <select
                                                                aria-label="Link target"
                                                                value={pick[k] ?? 0}
                                                                onChange={(e) => setPick((p) => ({ ...p, [k]: Number(e.target.value) }))}
                                                                disabled={done}
                                                                className="max-w-full truncate rounded-md bg-transparent font-semibold text-black dark:text-white"
                                                            >
                                                                {o.candidates.map((c, i) => <option key={c.targetId} value={i}>{c.targetTitle}</option>)}
                                                            </select>
                                                        ) : (
                                                            <span className="break-words font-semibold text-black dark:text-white">{t.targetTitle}</span>
                                                        )}
                                                        {tLive ? <a href={tLive} target="_blank" rel="noreferrer" className="break-all text-caption-2 text-primary hover:opacity-70">{t.targetUrl}</a> : <span className="break-all text-caption-2 text-grey">{t.targetUrl}</span>}
                                                        <span className="rounded-md bg-grey-light/60 px-1.5 py-0.5 text-caption-2 text-grey dark:bg-dark-3">{KIND_LABEL[o.kind]}</span>
                                                    </div>
                                                </div>
                                                <div className="flex shrink-0 flex-wrap items-center gap-2">
                                                    {!o.anchor ? (
                                                        <Link href={editorHref(o.sourceId)} className="text-caption-1 text-primary hover:opacity-70">Open the editor to add it</Link>
                                                    ) : done ? (
                                                        <>
                                                            <span className="inline-flex items-center gap-1.5 text-caption-1 font-semibold text-[#0a7a5f] dark:text-success">
                                                                <Icon className="h-4 w-4 fill-[#0a7a5f] dark:fill-success" name="check" />
                                                                Saved as draft
                                                            </span>
                                                            <Link href={editorHref(o.sourceId)} className="text-caption-1 text-primary hover:opacity-70">Open editor</Link>
                                                        </>
                                                    ) : (
                                                        <button type="button" onClick={() => void applyOne(o)} disabled={busyKey === k || bulkBusy} className="btn-secondary h-9 px-3.5 text-caption-1 disabled:opacity-60">
                                                            {busyKey === k ? "Applying…" : "Apply"}
                                                        </button>
                                                    )}
                                                    {bulk && !done && (
                                                        <button type="button" onClick={() => void dismiss(o)} disabled={busyKey === k || bulkBusy} className="h-9 px-2 text-caption-1 text-grey hover:text-black disabled:opacity-60 dark:hover:text-white">
                                                            Dismiss
                                                        </button>
                                                    )}
                                                </div>
                                            </li>
                                        );
                                    })}
                                </ul>
                            </Card>
                        );
                    })}
                    {(data?.orphans?.length ?? 0) > 0 && (
                        <Card className="!p-5">
                            {/* Below the opportunities and folded: they are what the page is for. */}
                            <details>
                                <summary className="cursor-pointer text-title text-black dark:text-white">Orphan pages ({data!.orphans!.length})</summary>
                                <p className="my-2 text-caption-2 text-grey">Indexable pages no other page links to in its text, and the site navigation does not either.</p>
                                <ul className="flex flex-col gap-1 text-body-sm">
                                    {data!.orphans!.slice(0, 50).map((o) => (
                                        <li key={o.id} className="flex flex-wrap gap-x-2"><span className="font-semibold text-black dark:text-white">{o.title}</span><span className="break-all text-caption-2 text-grey">{o.path}</span></li>
                                    ))}
                                </ul>
                            </details>
                        </Card>
                    )}
                </>
            )}

            {bulk && hidden.length > 0 && (
                <div>
                    <button type="button" onClick={() => setShowHidden((v) => !v)} className="text-caption-1 text-primary hover:opacity-70">
                        {showHidden ? "Hide dismissed" : `Show dismissed (${hidden.length})`}
                    </button>
                    {showHidden && (
                        <Card className="mt-3 !p-0">
                            <ul className="divide-y divide-grey-light dark:divide-grey-light/10">
                                {hidden.map((h) => (
                                        <li key={`${h.sourceId}>${h.targetId}`} className="flex flex-col gap-2 px-4 py-3 sm:flex-row sm:items-center sm:px-5">
                                            <span className="min-w-0 grow break-words text-body-sm text-black dark:text-white">
                                                {h.sourceTitle} <span className="text-grey">to</span> {h.targetTitle} <span className="break-all text-caption-2 text-grey">{h.targetUrl}</span>
                                            </span>
                                            <button type="button" onClick={() => void restore(h)} className="btn-secondary h-9 shrink-0 px-3.5 text-caption-1">Restore</button>
                                        </li>
                                ))}
                            </ul>
                        </Card>
                    )}
                </div>
            )}
        </div>
    );
};

export default InternalLinks;

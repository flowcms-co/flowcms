"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useCallback, useEffect, useRef, useState } from "react";
import Card from "@/components/ui/Card";
import EmptyState from "@/components/ui/EmptyState";
import Icon from "@/components/ui/Icon";
import UpgradeLock from "@/components/ui/UpgradeLock";
import Sparkline from "@/components/charts/Sparkline";
import { useAuth } from "@/components/providers/AuthProvider";
import { useJobs } from "@/components/providers/JobsProvider";
import { usePlan } from "@/components/providers/LicenseProvider";
import { api, ApiError } from "@/lib/api";
import { cn } from "@/lib/cn";
import { BAND_STYLE, pct, rowsOf, type Report, type Row } from "@/lib/similarity";
import SimilarityRules from "./SimilarityRules";
import { useTimeZone } from "@/components/providers/TimeZoneProvider";
import { formatDateTimeYear } from "@/lib/format";

type History = { reports: { createdAt: string; clusters: { key: string; meanPairwise: number }[] }[] };

const COLS = "md:grid-cols-[minmax(0,2fr)_4rem_5.5rem_minmax(0,9rem)_6rem_minmax(0,8rem)]";
const num = (n: number) => Math.round(n).toLocaleString("en-US");

const Passages = ({ row }: { row: Row }) => (
    <div className="min-w-0">
        <h4 className="mb-2 text-body-sm font-semibold text-black dark:text-white">Most repeated passages</h4>
        {!row.topPassages?.length ? <p className="text-caption-2 text-grey">No passage appears on more than one page.</p> : (
            <ul className="flex flex-col gap-2">
                {row.topPassages.map((p) => (
                    <li key={p.text} className="flex min-w-0 items-center gap-3 rounded-xl border border-grey-light/70 p-2.5 dark:border-grey-light/10">
                        <span className="min-w-0 grow truncate text-caption-1 text-black dark:text-white" title={p.text}>&ldquo;{p.text}&rdquo;</span>
                        <span className="shrink-0 text-caption-2 text-grey">on {p.count} of {row.pages} pages</span>
                    </li>
                ))}
            </ul>
        )}
    </div>
);

const Worst = ({ row }: { row: Row }) => (
    <div className="min-w-0">
        <h4 className="mb-2 text-body-sm font-semibold text-black dark:text-white">Pages that repeat the most</h4>
        <ul className="flex flex-col gap-2">
            {(row.worst ?? []).slice(0, 20).map((w) => (
                <li key={w.id} className="flex min-w-0 flex-col gap-1 rounded-xl border border-grey-light/70 p-2.5 dark:border-grey-light/10 sm:flex-row sm:items-center sm:gap-3">
                    <Link href={`/content/editor?id=${w.id}`} className="min-w-0 grow truncate text-caption-1 font-semibold text-primary hover:opacity-70 dark:text-lilac" title={w.path ?? w.id}>{w.path ?? w.id}</Link>
                    <span className="shrink-0 text-caption-2 text-grey">{pct(w.mean)} shared</span>
                    {w.closestId && (
                        <span className="flex min-w-0 shrink-0 items-center gap-1 text-caption-2 text-grey sm:max-w-[16rem]">
                            closest {pct(w.closest)}:
                            <Link href={`/content/editor?id=${w.closestId}`} className="min-w-0 truncate text-primary hover:opacity-70 dark:text-lilac" title={w.closestPath ?? w.closestId}>{w.closestPath ?? "open page"}</Link>
                        </span>
                    )}
                </li>
            ))}
        </ul>
    </div>
);

/** The shape of the drill-down for a workspace without the feature: nothing real is in it. */
const DrillSkeleton = () => (
    <div className="grid gap-4 p-4 md:grid-cols-2" aria-hidden>
        {[0, 1].map((c) => (
            <div key={c} className="flex flex-col gap-2">
                {[0, 1, 2, 3].map((r) => <div key={r} className="h-9 rounded-xl bg-lavender-mist/70 dark:bg-dark-3" />)}
            </div>
        ))}
    </div>
);

const Trend = ({ row, history }: { row: Row; history?: History | null }) => {
    const points = (history?.reports ?? []).map((r) => r.clusters.find((c) => c.key === row.key)?.meanPairwise).filter((v): v is number => typeof v === "number");
    return (
        <div className="min-w-0">
            <h4 className="mb-1 text-body-sm font-semibold text-black dark:text-white">Trend</h4>
            {points.length < 2 ? <p className="text-caption-2 text-grey">A trend shows once the cluster has been scanned twice.</p> : (
                <div className="flex items-center gap-3">
                    <div className="w-40 max-w-full"><Sparkline data={points.map((p) => Math.round(p * 100))} height={36} /></div>
                    <span className="text-caption-2 text-grey">mean shared text over the last {points.length} scans: {pct(points[0])} to {pct(points[points.length - 1])}</span>
                </div>
            )}
        </div>
    );
};

const Similarity = () => {
    const tz = useTimeZone();
    const { can } = useAuth();
    const { locked } = usePlan();
    const { enqueue, jobs } = useJobs();
    const wanted = useSearchParams().get("cluster");
    const [reports, setReports] = useState<Report[] | null>(null);
    const [forbidden, setForbidden] = useState(false);
    const [failed, setFailed] = useState("");
    const [open, setOpen] = useState<string | null>(wanted);
    const [history, setHistory] = useState<Record<string, History | null>>({});
    const [job, setJob] = useState<string | null>(null);
    const [starting, setStarting] = useState(false);
    const target = useRef<HTMLLIElement | null>(null);
    const premium = !locked("similarity_meter");

    const load = useCallback(async () => {
        try {
            setReports((await api<{ reports: Report[] }>("/seo/similarity")).reports);
            setFailed("");
        } catch (e) {
            if (e instanceof ApiError && e.status === 403) setForbidden(true);
            else setFailed(e instanceof Error ? e.message : "Could not load the report.");
            setReports((r) => r ?? []);
        }
    }, []);
    useEffect(() => {
        // eslint-disable-next-line react-hooks/set-state-in-effect -- one-time fetch on mount
        void load();
    }, [load]);

    // The job toast shows progress; the table reloads when this job ends.
    const status = jobs.find((j) => j.id === job)?.status;
    useEffect(() => {
        if (!job || !(status === "SUCCEEDED" || status === "PARTIAL" || status === "FAILED")) return;
        // eslint-disable-next-line react-hooks/set-state-in-effect -- follows the job store: clear the finished job, then reload once
        setJob(null);
        void load();
    }, [job, status, load]);

    const scan = async () => {
        setStarting(true);
        try {
            const j = await enqueue("/seo/similarity/scan", {}, "Scan page similarity");
            if (j?.id) setJob(j.id);
        } catch (e) {
            setFailed(e instanceof Error ? e.message : "Could not start the scan.");
        } finally {
            setStarting(false);
        }
    };

    const rows = rowsOf(reports ?? []);
    const open_ = rows.find((r) => r.id === open);
    useEffect(() => { if (open_) target.current?.scrollIntoView?.({ block: "start" }); }, [open_?.id]); // eslint-disable-line react-hooks/exhaustive-deps

    // History of the open cluster's rule, once, for Enterprise.
    const openRule = open_?.ruleKey;
    useEffect(() => {
        if (!premium || !openRule || openRule in history) return;
        api<History>(`/seo/similarity/history?rule=${encodeURIComponent(openRule)}`)
            .then((h) => setHistory((m) => ({ ...m, [openRule]: h })))
            .catch(() => setHistory((m) => ({ ...m, [openRule]: null })));
    }, [premium, openRule, history]);

    const lastScan = (reports ?? []).map((r) => r.createdAt).sort().pop();
    const scanning = starting || !!job;
    const ScanButton = can("seo.manage") ? (
        <button type="button" onClick={scan} disabled={scanning} className="btn-primary btn-sm gap-1.5">
            <Icon name="refresh" className="h-4 w-4 fill-white" /> {scanning ? "Scanning..." : "Scan now"}
        </button>
    ) : null;

    if (reports === null) return null;
    if (forbidden) return <Card><EmptyState variant="bare" icon="lock" title="No access" description="Your role can't open the SEO reports. Ask a workspace owner for SEO access." /></Card>;

    return (
        <div className="flex flex-col gap-6">
            {failed && <p role="alert" className="rounded-xl bg-error/10 px-3 py-2 text-caption-1 text-error">{failed}</p>}
            {!rows.length ? (
                <Card>
                    {!reports.length ? (
                        <EmptyState variant="bare" icon="search" title="No scan yet" description="Scan once to see how much of its text each group of pages repeats. Pages are grouped by a rule, such as every city page of one service." >
                            {ScanButton}
                        </EmptyState>
                    ) : (
                        <EmptyState variant="bare" icon="document" title="No clusters found" description="Clusters come from page types routed by two references, for example /service/city. Your pages don't have that shape. On Enterprise you can set your own rule below.">
                            {ScanButton}
                        </EmptyState>
                    )}
                </Card>
            ) : (
                <Card className="!p-0 overflow-hidden">
                    <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4">
                        <div className="min-w-0">
                            <h2 className="text-h5 text-black dark:text-white">Clusters, most worth fixing first</h2>
                            <p className="text-caption-2 text-grey">Last scan {lastScan ? formatDateTimeYear(lastScan, tz) : "never"}. Priority is the share repeated times the pages&rsquo; Search Console impressions, or the page count when there is no data.</p>
                        </div>
                        {ScanButton}
                    </div>
                    <div className={cn("hidden gap-3 border-y border-grey-light/60 bg-lavender-mist/40 px-5 py-2 text-caption-2 font-semibold text-grey dark:border-grey-light/10 dark:bg-dark-3/30 md:grid", COLS)} role="row">
                        <span>Cluster</span><span>Pages</span><span>Shared</span><span>Unique words per page</span><span>Band</span><span>Priority</span>
                    </div>
                    <ul>
                        {rows.map((r, i) => {
                            const isOpen = r.id === open;
                            const st = BAND_STYLE[r.band];
                            return (
                                <li key={r.id} ref={isOpen ? target : undefined} className="border-b border-grey-light/40 last:border-0 dark:border-grey-light/10">
                                    <button type="button" aria-expanded={isOpen} onClick={() => setOpen(isOpen ? null : r.id)} className={cn("grid w-full grid-cols-2 items-center gap-x-3 gap-y-1 px-5 py-3 text-left transition-colors hover:bg-lavender-mist/50 dark:hover:bg-dark-3/40", COLS)}>
                                        <span className="col-span-2 flex min-w-0 items-center gap-2 md:col-span-1">
                                            <Icon name="arrow-down" className={cn("h-3.5 w-3.5 shrink-0 fill-grey transition-transform", !isOpen && "-rotate-90")} />
                                            <span className="min-w-0 truncate text-body-sm font-semibold text-black dark:text-white" title={r.label}>{r.label}</span>
                                        </span>
                                        <span className="text-caption-1 text-black dark:text-white"><span className="mr-1 text-caption-2 text-grey md:hidden">Pages</span>{r.pages}</span>
                                        <span className="text-caption-1 font-semibold text-black dark:text-white"><span className="mr-1 text-caption-2 font-normal text-grey md:hidden">Shared</span>{pct(r.meanPairwise)}</span>
                                        <span className="min-w-0 text-caption-1 text-black dark:text-white">
                                            <span className="mr-1 text-caption-2 text-grey md:hidden">Unique words</span>{num(r.uniqueWords8)}
                                            <span className="block truncate text-caption-2 text-grey">{r.uniqueWordsFull != null ? `${num(r.uniqueWordsFull)} across all ${r.pages} pages` : "8-page sample"}</span>
                                        </span>
                                        <span><span className={cn("inline-flex rounded-md px-2 py-0.5 text-caption-2 font-semibold", st.chip)} data-band={r.band}>{st.label}</span></span>
                                        <span className="min-w-0 text-caption-2 text-grey">
                                            <span className="text-caption-1 font-semibold text-black dark:text-white">#{i + 1}</span>{" "}
                                            {r.allNoindex ? "all noindex" : r.valueSource === "impressions" ? "by impressions" : "by page count"}
                                        </span>
                                    </button>
                                    {isOpen && (
                                        <div className="border-t border-grey-light/40 bg-lavender-mist/20 dark:border-grey-light/10 dark:bg-dark-3/20">
                                            <UpgradeLock feature="similarity_meter" title="See what to rewrite" description="Open a cluster to see the pages that repeat the most, their closest sibling, the passages repeated across pages and the trend." includes={["Worst pages with closest sibling", "Most repeated passages", "Trend over the last 12 scans"]}>
                                                {premium ? (
                                                    <div className="flex flex-col gap-5 p-4 sm:p-5">
                                                        <div className="grid gap-5 lg:grid-cols-2"><Worst row={r} /><Passages row={r} /></div>
                                                        <Trend row={r} history={history[r.ruleKey]} />
                                                    </div>
                                                ) : <DrillSkeleton />}
                                            </UpgradeLock>
                                        </div>
                                    )}
                                </li>
                            );
                        })}
                    </ul>
                </Card>
            )}
            <UpgradeLock feature="similarity_meter" title="Set your own cluster rules" description="Choose the content type, how pages are grouped, which words to ignore and where your own green, amber and red lines sit." includes={["Rule editor", "Healthy-band editor", "Scores per cluster over time"]}>
                <SimilarityRules onChanged={load} />
            </UpgradeLock>
        </div>
    );
};

export default Similarity;

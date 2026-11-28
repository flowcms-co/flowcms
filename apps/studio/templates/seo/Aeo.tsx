"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import Link from "next/link";
import { Cell, Pie, PieChart, ResponsiveContainer } from "recharts";
import Card from "@/components/ui/Card";
import Icon from "@/components/ui/Icon";
import BrandIcon from "@/components/ui/BrandIcon";
import { resolveBrand } from "@/lib/brands";
import MetricBar from "@/components/ui/MetricBar";
import CountUp from "@/components/motion/CountUp";
import StatNumber from "@/components/motion/StatNumber";
import ConnectLock from "@/components/ui/ConnectLock";
import { api } from "@/lib/api";
import { cn } from "@/lib/cn";
import { useConnections } from "@/lib/useConnections";
import LiveBadge from "./LiveBadge";
import { agoLabel, limitingRows, readinessRows, sampleLine, type ReadinessResp } from "./aeoView";
import FileGenModal from "./FileGenModal";

/* ── types ── */
type AeoResp = {
    hasData: boolean;
    brand?: string;
    score?: number;
    engines?: { id: string; name: string; citedQueries: number; totalQueries: number; runs: number; share: number }[];
    matrix?: { query: string; cells: { engine: string; timesCited: number; runs: number }[] }[];
    referral?: { platform: string; sessions: number }[];
    landing?: { path: string; sessions: number }[];
};
type AuditLive = {
    hasData: boolean;
    crawledAt?: string;
    readiness?: ReadinessResp;
    files?: {
        robots: { present: boolean; hasSitemapRef: boolean; blocksAiBots: boolean };
        sitemap: { present: boolean; urls: number };
        llmsTxt: { present: boolean };
    };
};
type IssuesResp = {
    building?: boolean;
    score: number | null;
    counts: { total: number; pages: number; aiFixable: number; clean: number };
    categories: { key: string; label: string; count: number }[];
    groups: { key: string; count: number; pages?: { url: string | null }[] }[];
};

/* ── constants ── */
const RANGES = [
    { value: "7", label: "Last 7 days" },
    { value: "30", label: "Last 30 days" },
    { value: "90", label: "Last 90 days" },
];

const PLATFORM_COLORS: Record<string, string> = {
    ChatGPT: "#10A37F",
    Perplexity: "#5436DA",
    "Google Gemini": "#4285F4",
    Gemini: "#4285F4",
    Claude: "#D97757",
    Copilot: "#0078D4",
    "Microsoft Copilot": "#0078D4",
    "Google AI Overviews": "#E37400",
    Grok: "#1A1A2E",
    DeepSeek: "#3B82F6",
};
const FALLBACK_COLORS = ["#6C5CE7", "#3B82F6", "#00B894", "#F5A623", "#E91E63"];
const pcColor = (name: string, i: number) => PLATFORM_COLORS[name] ?? FALLBACK_COLORS[i % 5];

const DATA_SOURCES = [
    { label: "Google Analytics 4", icon: "chart", color: "#E37400" },
    { label: "Google Search Console", icon: "search", color: "#4285F4" },
    { label: "Site Crawler", icon: "compass", color: "#6C5CE7" },
];


const READINESS_ICONS: Record<string, string> = {
    schema: "grid",
    faq: "hash",
    entity: "users",
    internal: "compass",
};

/* ── helpers ── */
const fmtNum = (n: number) =>
    n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M` : n >= 1_000 ? `${(n / 1_000).toFixed(1)}K` : `${Math.round(n)}`;

const readinessRating = (v: number) =>
    v >= 85
        ? { label: "Excellent", color: "#00B894" }
        : v >= 70
          ? { label: "Good", color: "#00B894" }
          : v >= 50
            ? { label: "Needs Improvement", color: "#F5A623" }
            : { label: "Poor", color: "#E24B4A" };

/* ── sub-components ── */

const PlatformGlyph = ({ name, color, className }: { name: string; color: string; className?: string }) => {
    const k = name.toLowerCase();
    if (k.includes("chatgpt") || k.includes("openai"))
        return (
            <svg viewBox="0 0 24 24" className={className} fill="none" stroke={color} strokeWidth="2.4" aria-hidden>
                <circle cx="12" cy="12" r="8" />
                <circle cx="12" cy="12" r="2.4" fill={color} stroke="none" />
            </svg>
        );
    if (k.includes("perplexity"))
        return (
            <svg viewBox="0 0 24 24" className={className} aria-hidden fill={color}>
                <rect x="3" y="5" width="14" height="2.6" rx="1.3" />
                <rect x="3" y="10.7" width="18" height="2.6" rx="1.3" />
                <rect x="7" y="16.4" width="14" height="2.6" rx="1.3" />
            </svg>
        );
    if (k.includes("gemini") || k.includes("bard"))
        return (
            <svg viewBox="0 0 24 24" className={className} aria-hidden>
                <path d="M12 2c.4 5.2 4.6 9.4 9.8 9.8C16.6 12.2 12.4 16.4 12 21.6 11.6 16.4 7.4 12.2 2.2 11.8 7.4 11.4 11.6 7.2 12 2z" fill={color} />
            </svg>
        );
    if (k.includes("claude") || k.includes("anthropic"))
        return (
            <svg viewBox="0 0 24 24" className={className} fill="none" stroke={color} strokeWidth="2.1" strokeLinecap="round" aria-hidden>
                <path d="M12 2.5v19M2.5 12h19M5.2 5.2l13.6 13.6M18.8 5.2 5.2 18.8" />
            </svg>
        );
    if (k.includes("copilot") || k.includes("bing"))
        return (
            <svg viewBox="0 0 24 24" className={className} aria-hidden>
                <path d="M12 3l1.8 4.8L18.6 9l-4.8 1.8L12 15.6l-1.8-4.8L5.4 9l4.8-1.8L12 3z" fill={color} />
                <circle cx="19" cy="5" r="2.2" fill={color} />
            </svg>
        );
    return (
        <svg viewBox="0 0 24 24" className={className} fill="none" stroke={color} strokeWidth="2" aria-hidden>
            <circle cx="12" cy="12" r="9" />
            <path d="M9 12h6M12 9v6" />
        </svg>
    );
};


/* ── main component ── */
const Aeo = ({ range = "30" }: { range?: string }) => {
    const [aeo, setAeo] = useState<AeoResp | null>(null);
    const [audit, setAudit] = useState<AuditLive | null>(null);
    const [issues, setIssues] = useState<IssuesResp | null>(null);
    const [genKind, setGenKind] = useState<"llms" | "robots" | "sitemap" | null>(null);
    const [rerunning, setRerunning] = useState(false);
    const [issuesFailed, setIssuesFailed] = useState(false);
    const { connections: conn, loading: connLoading } = useConnections();

    const loadAudit = useCallback(() => {
        api<AuditLive>("/seo/audit")
            .then((d) => setAudit(d.hasData ? d : null))
            .catch(() => {});
    }, []);

    useEffect(() => {
        api<AeoResp>("/seo/aeo").then(setAeo).catch(() => {});
        loadAudit();
        api<IssuesResp>("/seo/scan/issues").then((d) => setIssues(d.building ? null : d)).catch(() => setIssuesFailed(true));
    }, [loadAudit]);

    /* ── platform data ── */
    const referral = useMemo(() => aeo?.referral ?? [], [aeo]);
    const referralLive = referral.length > 0;
    const totalAiSessions = referralLive ? referral.reduce((s, r) => s + r.sessions, 0) : 0;

    const platformData = useMemo(() => {
        const base = referralLive
            ? [...referral].sort((a, b) => b.sessions - a.sessions).map((r, i) => ({ name: r.platform, sessions: r.sessions, color: pcColor(r.platform, i) }))
            : [];
        const total = base.reduce((s, p) => s + p.sessions, 0) || 1;
        return base.map((p) => ({ ...p, pct: Math.round((p.sessions / total) * 100) }));
    }, [referral, referralLive]);

    const maxPlatformSessions = Math.max(1, ...platformData.map((p) => p.sessions));
    const donutSegments = platformData.map((p) => ({ label: p.name, value: p.sessions, color: p.color }));

    const topPlatform = platformData[0];

    /* ── readiness (a bar with no measurement shows "Not measured") ── */
    const readiness = useMemo(() => readinessRows(audit?.readiness), [audit]);
    const sample = sampleLine(audit?.readiness);
    const limitingIssues = useMemo(() => limitingRows(issues?.groups), [issues]);

    /* ── KPI definitions ── */
    const kpiCards = [
        { key: "sessions", label: "AI Sessions", value: referralLive ? fmtNum(totalAiSessions) : "—", color: "#10A37F", icon: "overview" as const },
        { key: "users", label: "AI Users", value: "—", color: "#5436DA", icon: "users" as const },
        { key: "engRate", label: "Engagement Rate", value: "—", color: "#4285F4", icon: "chart" as const },
        { key: "avgTime", label: "Avg. Engagement Time", value: "—", color: "#E91E63", icon: "clock" as const },
    ];

    const aiPages = aeo?.landing ?? [];
    const maxAiSessions = Math.max(1, ...aiPages.map((p) => p.sessions));

    return (
        <ConnectLock
            connected={conn.ga4 || conn.aeo}
            loading={connLoading}
            brand="Google Analytics"
            title="Connect AI search analytics"
            description="Connect Google Analytics 4 (or an AEO provider) to see sessions and visibility across AI answer engines."
            href="/settings/integrations?tab=analytics"
            ctaLabel="Connect analytics"
        >
        <div className="flex flex-col gap-6">
            {/* ── KPI strip ── */}
            <div className="grid grid-cols-2 gap-4 xl:grid-cols-4">
                {kpiCards.map((k) => (
                    <Card key={k.key} className="!p-5 transition-shadow hover:shadow-lift">
                        <div className="mb-3 flex items-center gap-2.5">
                            <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[0.625rem]" style={{ backgroundColor: `${k.color}18` }}>
                                <Icon className="h-5 w-5" name={k.icon} fill={k.color} />
                            </span>
                            <span className="text-caption-1 text-grey">{k.label}</span>
                        </div>
                        <StatNumber value={k.value} className="block font-poppins text-[1.875rem] leading-none font-extrabold text-black dark:text-white" />
                        <p className="mt-2 text-caption-2 text-grey">{k.value === "—" ? "Not measured" : "From Google Analytics 4"}</p>
                    </Card>
                ))}
            </div>

            {/* ── AI Ecosystem ── */}
            <Card className="!p-6">
                <div className="mb-1 flex flex-wrap items-center gap-2">
                    <h2 className="text-h5 text-black dark:text-white">AI Ecosystem</h2>
                    <LiveBadge live={referralLive} source="GA4" />
                </div>
                <p className="mb-6 text-caption-2 text-grey">
                    Sessions from AI platforms in the {RANGES.find((r) => r.value === range)?.label.toLowerCase() ?? "last 30 days"}
                </p>

                <div className="grid grid-cols-1 gap-8 lg:grid-cols-[11rem_1fr]">
                    {/* Donut */}
                    <div className="relative mx-auto shrink-0" style={{ width: 176, height: 176 }}>
                        <ResponsiveContainer width="100%" height="100%" minWidth={0} minHeight={0}>
                            <PieChart>
                                <Pie
                                    data={donutSegments}
                                    dataKey="value"
                                    cx="50%"
                                    cy="50%"
                                    innerRadius="74%"
                                    outerRadius="100%"
                                    startAngle={90}
                                    endAngle={-270}
                                    paddingAngle={1}
                                    stroke="none"
                                    animationDuration={900}
                                >
                                    {donutSegments.map((s) => (
                                        <Cell key={s.label} fill={s.color} style={{ outline: "none" }} />
                                    ))}
                                </Pie>
                            </PieChart>
                        </ResponsiveContainer>
                        <div className="absolute inset-0 flex flex-col items-center justify-center text-center">
                            <CountUp value={totalAiSessions} className="font-poppins text-[1.625rem] leading-none font-extrabold text-black dark:text-white" />
                            <span className="mt-1 text-caption-2 text-grey">Total Sessions</span>
                        </div>
                    </div>

                    {/* Platform list */}
                    <div className="flex flex-col justify-center gap-3.5">
                        {platformData.length === 0 && (
                            <p className="text-caption-2 text-grey">No AI platform sessions yet.</p>
                        )}
                        {platformData.map((p) => (
                            <div key={p.name} className="flex items-center gap-3">
                                {resolveBrand(p.name) ? (
                                    <BrandIcon brand={p.name} size={32} rounded="rounded-[0.5rem]" label={p.name} />
                                ) : (
                                    <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-[0.5rem]" style={{ backgroundColor: `${p.color}18` }}>
                                        <PlatformGlyph name={p.name} color={p.color} className="h-4 w-4" />
                                    </span>
                                )}
                                <span className="w-24 shrink-0 text-body-sm font-medium text-black dark:text-white">{p.name}</span>
                                <div className="grow">
                                    <MetricBar
                                        percent={Math.round((p.sessions / maxPlatformSessions) * 100)}
                                        color={p.color}
                                        trackClassName="h-2 rounded-md bg-grey-light/50 dark:bg-grey-light/10"
                                        barClassName="rounded-md"
                                    />
                                </div>
                                <CountUp value={p.sessions} className="w-12 shrink-0 text-right text-body-sm font-semibold text-black dark:text-white" />
                                <span className="w-9 shrink-0 text-right text-caption-1 font-bold" style={{ color: p.color }}>
                                    {p.pct}%
                                </span>
                            </div>
                        ))}
                    </div>
                </div>

                {/* Highlights row */}
                <div className="mt-6 grid grid-cols-1 gap-4 rounded-2xl border border-grey-light p-4 dark:border-grey-light/10 sm:grid-cols-3">
                    <div className="flex items-center gap-3">
                        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[0.75rem] bg-[#F5A623]/15">
                            <svg viewBox="0 0 24 24" className="h-5 w-5" aria-hidden>
                                <path fill="#F5A623" d="M12 2l2.4 7.4H22l-6.2 4.5 2.4 7.4L12 17l-6.2 4.3 2.4-7.4L2 9.4h7.6L12 2z" />
                            </svg>
                        </span>
                        <div className="min-w-0">
                            <div className="text-caption-2 text-grey">Top Platform</div>
                            <div className="truncate text-body font-semibold text-black dark:text-white">{topPlatform?.name ?? "—"}</div>
                            <div className="text-caption-2 text-grey">{topPlatform ? `${topPlatform.pct}% of AI sessions` : "No data yet"}</div>
                        </div>
                    </div>
                    <div className="flex items-center gap-3 sm:border-l sm:border-grey-light sm:pl-4 dark:sm:border-grey-light/10">
                        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[0.75rem] bg-primary/10">
                            <Icon className="h-5 w-5 fill-primary dark:fill-lilac" name="overview" />
                        </span>
                        <div className="min-w-0">
                            <div className="text-caption-2 text-grey">Fastest Growth</div>
                            <div className="truncate text-body font-semibold text-black dark:text-white">—</div>
                            <div className="text-caption-2 text-grey">No data yet</div>
                        </div>
                    </div>
                    <div className="flex items-center gap-3 sm:border-l sm:border-grey-light sm:pl-4 dark:sm:border-grey-light/10">
                        <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[0.75rem] bg-[#4285F4]/10">
                            <Icon className="h-5 w-5" name="clock" fill="#4285F4" />
                        </span>
                        <div className="min-w-0">
                            <div className="text-caption-2 text-grey">Best Engagement</div>
                            <div className="truncate text-body font-semibold text-black dark:text-white">—</div>
                            <div className="text-caption-2 text-grey">No data yet</div>
                        </div>
                    </div>
                </div>
            </Card>

            {/* ── Top AI Landing Pages (only when GA4 has them) ── */}
            {aiPages.length > 0 && (
                <Card className="!p-0 overflow-hidden">
                    <div className="border-b border-grey-light p-5 dark:border-grey-light/10">
                        <div className="flex flex-wrap items-center gap-2">
                            <h2 className="text-h5 text-black dark:text-white">Top AI Landing Pages</h2>
                            <LiveBadge live source="GA4" />
                        </div>
                        <p className="mt-0.5 text-caption-2 text-grey">Pages most frequently visited from AI assistants and answer engines.</p>
                    </div>
                    {aiPages.map((p, i) => (
                        <div
                            key={p.path}
                            className={cn(
                                "grid grid-cols-[2.5rem_1fr_8rem] items-center gap-x-3 px-5 py-3.5 transition-colors hover:bg-lavender-mist/40 dark:hover:bg-dark-3/40",
                                i < aiPages.length - 1 && "border-b border-grey-light/60 dark:border-grey-light/10",
                            )}
                        >
                            <span className="flex h-7 w-7 items-center justify-center rounded-lg bg-grey-light/50 text-caption-2 font-bold text-grey dark:bg-dark-3">{i + 1}</span>
                            <div className="truncate text-body-sm font-semibold text-black dark:text-white">{p.path}</div>
                            <div>
                                <span className="text-body-sm font-semibold text-black dark:text-white">{p.sessions} sessions</span>
                                <MetricBar
                                    percent={Math.round((p.sessions / maxAiSessions) * 100)}
                                    color="#10A37F"
                                    trackClassName="mt-1.5 h-1.5 rounded bg-grey-light/50 dark:bg-grey-light/10"
                                    barClassName="rounded"
                                />
                            </div>
                        </div>
                    ))}
                </Card>
            )}

            {/* ── AI Readiness + What's Limiting ── */}
            <div className="grid grid-cols-1 gap-6 xl:grid-cols-2">
                {/* AI Readiness */}
                <Card className="!p-5">
                    <div className="mb-1 flex flex-wrap items-center gap-2">
                        <h2 className="text-h5 text-black dark:text-white">AI Readiness</h2>
                        <LiveBadge live={!!audit?.readiness} source="Crawler" />
                    </div>
                    <p className="mb-5 text-caption-2 text-grey">How well your site is optimized for AI platforms</p>
                    <div className="flex flex-col gap-5">
                        {readiness.map((r) => {
                            const rating = r.value === null ? null : readinessRating(r.value);
                            return (
                                <div key={r.key} title={r.definition}>
                                    <div className="mb-2 flex items-center justify-between gap-2">
                                        <div className="flex items-center gap-2.5">
                                            <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-[0.5rem]" style={{ backgroundColor: `${r.color}18` }}>
                                                <Icon className="h-3.5 w-3.5" name={READINESS_ICONS[r.key] ?? "grid"} fill={r.color} />
                                            </span>
                                            <span className="text-body-sm font-medium text-black dark:text-white">{r.label}</span>
                                        </div>
                                        <div className="flex shrink-0 items-center gap-2">
                                            {rating ? (
                                                <>
                                                    <span className="text-body-sm font-bold text-black dark:text-white">{r.value}%</span>
                                                    <span
                                                        className="inline-flex items-center rounded-md px-2 py-0.5 text-[0.6875rem] font-semibold"
                                                        style={{ backgroundColor: `${rating.color}1a`, color: rating.color }}
                                                    >
                                                        {rating.label}
                                                    </span>
                                                </>
                                            ) : (
                                                <span className="text-body-sm font-medium text-grey">Not measured</span>
                                            )}
                                        </div>
                                    </div>
                                    <MetricBar
                                        percent={r.value ?? 0}
                                        color={r.color}
                                        trackClassName="h-2 rounded-md bg-grey-light/50 dark:bg-grey-light/10"
                                        barClassName="rounded-md"
                                    />
                                    <p className="mt-1 text-caption-2 text-grey">{r.value === null ? r.definition : `${r.basis}. ${r.definition}`}</p>
                                </div>
                            );
                        })}
                    </div>
                    {sample && <p className="mt-5 text-caption-2 text-grey">{sample}</p>}
                </Card>

                {/* What's Limiting Your AI Visibility */}
                <Card className="!p-5 flex flex-col">
                    <div className="mb-1 flex flex-wrap items-center gap-2">
                        <h2 className="text-h5 text-black dark:text-white">What&apos;s Limiting Your AI Visibility</h2>
                    </div>
                    <p className="mb-5 text-caption-2 text-grey">Issues impacting your visibility in AI platforms</p>

                    {issuesFailed && <p className="text-body-sm text-error">Could not load the scan results.</p>}
                    {!issuesFailed && !limitingIssues && <p className="text-body-sm text-grey">Loading...</p>}
                    <div className="flex flex-col gap-3">
                        {(limitingIssues ?? []).map((issue, i) => (
                            <Link
                                key={i}
                                href={issue.href}
                                className="flex items-center gap-3 rounded-xl border border-grey-light p-3 transition-colors hover:bg-lavender-mist/40 dark:border-grey-light/10 dark:hover:bg-dark-3/40"
                            >
                                <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[0.625rem]" style={{ backgroundColor: `${issue.color}15` }}>
                                    {issue.warning ? (
                                        <svg viewBox="0 0 24 24" className="h-4 w-4" fill="none" aria-hidden>
                                            <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" stroke={issue.color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
                                            <path d="M12 9v4M12 17h.01" stroke={issue.color} strokeWidth="2" strokeLinecap="round" />
                                        </svg>
                                    ) : (
                                        <Icon className="h-4 w-4" name="compass" fill={issue.color} />
                                    )}
                                </span>
                                {issue.count > 0 ? (
                                    <CountUp value={issue.count} className="font-poppins text-h5 font-extrabold shrink-0" style={{ color: issue.color }} />
                                ) : (
                                    <span className="shrink-0 text-body-sm font-semibold text-grey">None found</span>
                                )}
                                <span className="grow min-w-0 truncate text-body-sm text-black dark:text-white">{issue.label}</span>
                                <Icon className="h-4 w-4 shrink-0 fill-grey" name="arrow-right" />
                            </Link>
                        ))}
                    </div>

                    <div className="mt-auto pt-5">
                        <Link
                            href="/seo/optimizer"
                            className="flex w-full items-center justify-center gap-2 rounded-2xl bg-primary py-3.5 text-title font-semibold text-white shadow-glow transition-opacity hover:opacity-90 dark:bg-lilac"
                        >
                            <Icon className="h-4 w-4 fill-white" name="sparkles" />
                            Open AI Optimizer
                        </Link>
                    </div>
                </Card>
            </div>

            {/* ── Footer ── */}
            <div className="flex flex-wrap items-center justify-between gap-4 pt-1 text-caption-2 text-grey">
                <button
                    type="button"
                    onClick={() => {
                        setRerunning(true);
                        api("/seo/audit?refresh=1")
                            .catch(() => {})
                            .finally(() => {
                                loadAudit();
                                setRerunning(false);
                            });
                    }}
                    disabled={rerunning}
                    className="inline-flex items-center gap-2 transition-colors hover:text-primary disabled:opacity-60"
                >
                    Last updated: {rerunning ? "refreshing..." : agoLabel(audit?.crawledAt)}
                    <Icon className={cn("h-3.5 w-3.5 fill-grey", rerunning && "animate-spin")} name="refresh" />
                </button>
                <div className="flex flex-wrap items-center gap-x-5 gap-y-2">
                    <span>Data sources:</span>
                    {DATA_SOURCES.map((s) => (
                        <span key={s.label} className="inline-flex items-center gap-1.5">
                            {resolveBrand(s.label) ? (
                                <BrandIcon brand={s.label} size={14} bare label={s.label} />
                            ) : (
                                <Icon className="h-3.5 w-3.5" name={s.icon} fill={s.color} />
                            )}
                            {s.label}
                        </span>
                    ))}
                </div>
            </div>

            <FileGenModal open={!!genKind} onClose={() => { setGenKind(null); loadAudit(); }} kind={genKind} />
        </div>
        </ConnectLock>
    );
};

export default Aeo;

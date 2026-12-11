"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import type { Editor } from "@tiptap/react";
import Icon from "@/components/ui/Icon";
import ScoreRing from "@/components/ui/ScoreRing";
import Select from "@/components/ui/Select";
import { api } from "@/lib/api";
import { runAi, aiErrorMessage, useAiProviders } from "@/lib/useAi";
import { useAuth } from "@/components/providers/AuthProvider";
import { usePlan } from "@/components/providers/LicenseProvider";
import { cn } from "@/lib/cn";
import { escapeHtml } from "@flowcms/shared/strings";
import VersionHistory from "@/components/activity/VersionHistory";
import ActivityFeed from "@/components/activity/ActivityFeed";
import { actionLabel } from "@/lib/activity";
import SimilarityBadge from "./SimilarityBadge";
import { entryText } from "@/lib/entryText";
import { useSuggestions } from "@/components/editor/LinkAssist";
import { AgentMark } from "@/components/ui/Avatar";
import { useTimeZone } from "@/components/providers/TimeZoneProvider";
import { formatDateTimeYear, formatDateYear } from "@/lib/format";

type PanelTab = "seo" | "ai" | "review" | "schema" | "versions" | "activity";
type EntryData = Record<string, unknown>;

const TABS: { id: PanelTab; label: string; icon: string }[] = [
    { id: "seo", label: "SEO", icon: "chart" },
    { id: "ai", label: "AI", icon: "sparkles" },
    { id: "review", label: "Review", icon: "check" },
    { id: "schema", label: "Schema", icon: "document" },
    { id: "versions", label: "Versions", icon: "clock" },
    { id: "activity", label: "Activity", icon: "eye" },
];

const str = (v: unknown) => (typeof v === "string" ? v : "");
const toHtml = (text: string) =>
    text
        .split(/\n{2,}/)
        .map((p) => `<p>${escapeHtml(p.trim()).replace(/\n/g, "<br>")}</p>`)
        .join("");

type Props = {
    entryId: string | null;
    editor: Editor | null;
    title: string;
    data: EntryData;
    status: string;
    onReload: () => void;
    onStatus: (status: string) => void;
    /** Fields this panel saved, so the editor's copy of the entry stays current. */
    onData: (partial: EntryData) => void;
    /** The open text, edits included, for the similarity badge's live check; `tick` changes when it may have changed. */
    getDraft?: () => EntryData;
    tick?: unknown;
};

const RightPanel = ({ entryId, editor, title, data, status, onReload, onStatus, onData, getDraft, tick }: Props) => {
    const [tab, setTab] = useState<PanelTab>("seo");

    /** Merge a partial into the entry's data (backend merges server-side too).
     *  Resolves false when the save failed. On success the editor's copy is updated
     *  too: otherwise its next save would send the old values back over these, and
     *  a tab reopened later would show them as blank. */
    const patchData = useCallback(
        async (partial: EntryData): Promise<boolean> => {
            if (!entryId) return false;
            try {
                await api(`/entries/${entryId}`, { method: "PATCH", body: JSON.stringify({ data: partial }) });
                onData(partial);
                return true;
            } catch {
                return false;
            }
        },
        [entryId, onData],
    );

    return (
        <div className="flex flex-col h-full">
            <div className="flex items-center gap-1 p-2 border-b border-grey-light dark:border-grey-light/10">
                {TABS.map((t) => {
                    const active = tab === t.id;
                    return (
                        <button
                            key={t.id}
                            type="button"
                            onClick={() => setTab(t.id)}
                            title={t.label}
                            aria-label={t.label}
                            aria-pressed={active}
                            className={cn(
                                "inline-flex shrink-0 items-center justify-center h-9 rounded-xl text-caption-1 font-semibold transition-all",
                                active ? "gap-1.5 px-3 bg-primary text-white" : "w-9 text-grey hover:text-primary hover:bg-lavender-mist dark:hover:bg-dark-3",
                            )}
                        >
                            <Icon className={cn("w-4 h-4 shrink-0", active ? "fill-white" : "fill-grey")} name={t.icon} />
                            {active && <span>{t.label}</span>}
                        </button>
                    );
                })}
            </div>

            <div className="grow overflow-y-auto scrollbar-thin p-4">
                {!entryId ? (
                    <p className="text-caption-2 text-grey">Save the document once to enable SEO, versions, and review tools.</p>
                ) : (
                    <>
                        {tab === "seo" && <SeoTab editor={editor} title={title} data={data} patchData={patchData} entryId={entryId} getDraft={getDraft} tick={tick} />}
                        {tab === "ai" && <AiTab editor={editor} title={title} />}
                        {tab === "review" && <ReviewTab entryId={entryId} status={status} onStatus={onStatus} />}
                        {tab === "schema" && <SchemaTab title={title} data={data} patchData={patchData} />}
                        {tab === "versions" && <VersionHistory entryId={entryId} onRestored={onReload} />}
                        {tab === "activity" && <ActivityFeed entryId={entryId} />}
                    </>
                )}
            </div>
        </div>
    );
};

/* ---------------- SEO ---------------- */
const SeoTab = ({ editor, title, data, patchData, entryId, getDraft, tick }: { editor: Editor | null; title: string; data: EntryData; patchData: (p: EntryData) => Promise<boolean>; entryId: string; getDraft?: () => EntryData; tick?: unknown }) => {
    const { user } = useAuth();
    const { has } = usePlan();
    // advanced_rbac (Pro): this role can't edit SEO / metadata.
    const locked = !!user?.role.lockSeoMeta && has("advanced_rbac");
    // The meta title stays "linked" to the page title (mirroring it live) until the
    // user types a custom one; then `customMeta` holds the override. The backend
    // applies the same rule on save. Deriving the shown value (rather than syncing it
    // in an effect) keeps title edits reflected without a cascading re-render.
    const [customMeta, setCustomMeta] = useState(str(data.metaTitle));
    const [metaLinked, setMetaLinked] = useState(() => {
        const m = str(data.metaTitle).trim();
        return !m || m === title.trim();
    });
    const metaTitle = metaLinked ? title : customMeta;
    const [metaDescription, setMetaDescription] = useState(str(data.metaDescription));
    const [focusKeyword, setFocusKeyword] = useState(str(data.focusKeyword));
    const [saving, setSaving] = useState(false);
    const [saved, setSaved] = useState<"ok" | "failed" | null>(null);

    // All the page's copy (sections, intro, FAQs, body), not only the body editor: section-built pages have no body.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `tick` changes on every edit, so the open draft is re-read.
    const bodyText = useMemo(() => entryText(getDraft?.() ?? data) || (editor?.getText() ?? ""), [getDraft, data, editor, tick]);
    const words = bodyText.trim().split(/\s+/).filter(Boolean).length;
    const checks = useMemo(() => {
        const kw = focusKeyword.trim().toLowerCase();
        return [
            { label: "Meta title length", ok: metaTitle.length >= 30 && metaTitle.length <= 60, hint: `${metaTitle.length} chars (aim 30–60)` },
            { label: "Meta description length", ok: metaDescription.length >= 70 && metaDescription.length <= 160, hint: `${metaDescription.length} chars (aim 70–160)` },
            { label: "Focus keyword set", ok: kw.length > 0, hint: kw ? `“${focusKeyword}”` : "Add a focus keyword" },
            { label: "Keyword in title", ok: !!kw && metaTitle.toLowerCase().includes(kw), hint: "Use the keyword in the title" },
            { label: "Keyword in content", ok: !!kw && bodyText.toLowerCase().includes(kw), hint: "Mention the keyword in the page copy" },
            { label: "Content length", ok: words >= 300, hint: `${words} words (aim 300+)` },
        ];
    }, [metaTitle, metaDescription, focusKeyword, bodyText, words]);
    const suggestions = useSuggestions();
    const passed = checks.filter((c) => c.ok).length;
    const score = Math.round((passed / checks.length) * 100);

    const save = async () => {
        setSaving(true);
        const ok = await patchData({ metaTitle, metaDescription, focusKeyword });
        setSaving(false);
        setSaved(ok ? "ok" : "failed");
        setTimeout(() => setSaved(null), 2000);
    };

    return (
        <div className="flex flex-col gap-5">
            <div className="flex items-center gap-4">
                <ScoreRing value={score} label="SEO" size={96} />
                <div>
                    <div className="text-title text-black dark:text-white">{passed} / {checks.length} checks pass</div>
                    <p className="mt-1 text-caption-2 text-grey">Live score updates as you edit.</p>
                </div>
            </div>

            {suggestions.length > 0 && (
                <div data-testid="link-suggestions" className="flex flex-col gap-1.5">
                    <div className="text-body-sm font-medium text-black dark:text-white">{suggestions.length} link suggestion{suggestions.length === 1 ? "" : "s"}</div>
                    <ul className="flex flex-col">
                        {suggestions.map((s, i) => (
                            <li key={`${s.hit.from}:${s.hit.text}:${i}`}>
                                <button type="button" onClick={s.show} className="w-full rounded-xl px-2 py-1 text-left text-caption-1 hover:bg-lavender-mist dark:hover:bg-dark-3">
                                    <span className="font-medium text-primary">{s.hit.text}</span>
                                    <span className="text-grey"> to {s.hit.candidates[0]?.title}</span>
                                </button>
                            </li>
                        ))}
                    </ul>
                </div>
            )}

            {getDraft && <SimilarityBadge entryId={entryId} getDraft={getDraft} tick={tick} scope={str(data.slug)} />}

            {locked && (
                <div className="flex items-center gap-2 rounded-2xl bg-warning/10 px-3 py-2.5 text-caption-1 text-warning-ink">
                    <Icon className="h-4 w-4 shrink-0 fill-warning" name="lock" />
                    <span>SEO &amp; metadata are read-only for your role.</span>
                </div>
            )}

            <div className="flex flex-col gap-1.5">
                <Field label="Meta title">
                    <input
                        value={metaTitle}
                        onChange={(e) => {
                            const v = e.target.value;
                            setCustomMeta(v);
                            setMetaLinked(v.trim() === "" || v.trim() === title.trim());
                        }}
                        disabled={locked}
                        className="flow-input disabled:opacity-60"
                    />
                </Field>
                {!locked && (
                    <p className="text-[0.6875rem] text-grey">
                        {metaLinked ? (
                            "Linked to the page title — title edits update this automatically."
                        ) : (
                            <>
                                Custom meta title.{" "}
                                <button type="button" onClick={() => { setMetaLinked(true); setCustomMeta(""); }} className="text-primary underline">
                                    Reset to page title
                                </button>
                            </>
                        )}
                    </p>
                )}
            </div>
            <Field label="Meta description"><textarea rows={3} value={metaDescription} onChange={(e) => setMetaDescription(e.target.value)} disabled={locked} className="flow-input resize-none disabled:opacity-60" /></Field>
            <Field label="Focus keyword"><input value={focusKeyword} onChange={(e) => setFocusKeyword(e.target.value)} disabled={locked} className="flow-input disabled:opacity-60" /></Field>

            {!locked && (
                <div className="flex items-center gap-3">
                    <button type="button" onClick={save} disabled={saving} className="btn-primary h-9 px-4 text-caption-1 disabled:opacity-60">{saving ? "Saving…" : "Save SEO"}</button>
                    {saved && <span className={cn("text-caption-2", saved === "ok" ? "text-grey" : "text-error")}>{saved === "ok" ? "Saved" : "Could not save"}</span>}
                </div>
            )}

            <div className="flex flex-col gap-2">
                {checks.map((s) => (
                    <div key={s.label} className="flex items-start gap-2.5 rounded-xl border border-grey-light p-2.5 dark:border-grey-light/10">
                        <span className={cn("mt-0.5 flex items-center justify-center w-4 h-4 rounded-full shrink-0", s.ok ? "bg-success/15" : "bg-warning/15")}>
                            <Icon className={cn("w-3 h-3", s.ok ? "fill-success" : "fill-warning")} name={s.ok ? "check" : "clock"} />
                        </span>
                        <div>
                            <div className="text-body-sm text-black dark:text-white">{s.label}</div>
                            <div className="text-caption-2 text-grey">{s.hint}</div>
                        </div>
                    </div>
                ))}
            </div>
        </div>
    );
};

/* ---------------- AI ---------------- */
const AI_ACTIONS = [
    { id: "improve", label: "Improve writing", icon: "sparkles", prompt: "Improve the clarity, flow, and tone of this content. Return only the rewritten content." },
    { id: "shorten", label: "Make shorter", icon: "arrow-up", prompt: "Make this content more concise without losing meaning. Return only the rewritten content." },
    { id: "expand", label: "Expand", icon: "plus", prompt: "Expand this content with more detail and examples. Return only the rewritten content." },
    { id: "grammar", label: "Fix grammar & spelling", icon: "check", prompt: "Fix all grammar and spelling errors. Return only the corrected content." },
];

const AiTab = ({ editor, title }: { editor: Editor | null; title: string }) => {
    const { hasProvider } = useAiProviders();
    const [busy, setBusy] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);

    const run = async (action: (typeof AI_ACTIONS)[number]) => {
        if (!editor) return;
        const { from, to } = editor.state.selection;
        const selected = editor.state.doc.textBetween(from, to, "\n");
        const source = selected || editor.getText();
        if (!source.trim()) {
            setError("Write or select some text first.");
            return;
        }
        setBusy(action.id);
        setError(null);
        try {
            const res = await runAi({ feature: "ai.refresh", prompt: `${action.prompt}\n\n---\n${source}`, maxTokens: 2000 });
            const html = toHtml(res.text.trim());
            if (selected) editor.chain().focus().insertContent(html).run();
            else editor.commands.setContent(html);
        } catch (e) {
            setError(aiErrorMessage(e));
        } finally {
            setBusy(null);
        }
    };

    const generate = async () => {
        if (!editor) return;
        setBusy("generate");
        setError(null);
        try {
            const res = await runAi({ feature: "content.generate", prompt: `Write a well-structured article body for the title: “${title || "Untitled"}”. Use clear paragraphs and subheadings. Return only the article body.`, maxTokens: 3000 });
            editor.commands.setContent(toHtml(res.text.trim()));
        } catch (e) {
            setError(aiErrorMessage(e));
        } finally {
            setBusy(null);
        }
    };

    if (!hasProvider) {
        return (
            <div className="rounded-2xl border border-dashed border-grey-light p-4 text-caption-2 text-grey dark:border-grey-light/15">
                Connect an AI provider in Settings → Integrations to use AI in the editor.
            </div>
        );
    }

    return (
        <div className="flex flex-col gap-5">
            {error && <p className="rounded-xl bg-error/10 px-3 py-2 text-caption-2 text-error">{error}</p>}
            <div>
                <div className="text-caption-1 text-grey mb-2">Quick actions {editor && editor.state.selection.empty ? "(whole document)" : "(selection)"}</div>
                <div className="flex flex-col gap-1.5">
                    {AI_ACTIONS.map((a) => (
                        <button key={a.id} type="button" onClick={() => void run(a)} disabled={!!busy} className="flex items-center gap-3 px-3 py-2.5 rounded-xl border border-grey-light text-body-sm text-black transition-colors hover:border-primary hover:bg-lavender-mist disabled:opacity-60 dark:border-grey-light/10 dark:text-white dark:hover:bg-dark-3">
                            <Icon className="w-4 h-4 fill-primary" name={a.icon} />
                            {busy === a.id ? "Working…" : a.label}
                        </button>
                    ))}
                </div>
            </div>
            <button type="button" onClick={() => void generate()} disabled={!!busy} className="btn-primary h-11 w-full gap-2 disabled:opacity-60">
                <Icon className="w-5 h-5 fill-white" name="sparkles" />
                {busy === "generate" ? "Generating…" : "Generate draft from title"}
            </button>
            <p className="text-caption-2 text-grey">AI replaces the selected text, or the whole document when nothing is selected. Undo with Cmd/Ctrl+Z.</p>
        </div>
    );
};

/* ---------------- Schema ---------------- */
const SCHEMA_TYPES = ["WebPage", "Service", "LocalBusiness", "BlogPosting", "Article", "NewsArticle", "Product", "FAQPage", "HowTo", "Recipe", "Event", "Organization"];
const SchemaTab = ({ title, data, patchData }: { title: string; data: EntryData; patchData: (p: EntryData) => Promise<boolean> }) => {
    // Nothing stored means nothing set: show a neutral type, never imply BlogPosting.
    const [schemaType, setSchemaType] = useState(str(data.jsonLdType) || "WebPage");
    const [canonical, setCanonical] = useState(str(data.canonical));
    const [robots, setRobots] = useState(str(data.robots) || "index, follow");
    const [saving, setSaving] = useState(false);
    const [saved, setSaved] = useState<"ok" | "failed" | null>(null);

    const jsonLd = JSON.stringify({ "@context": "https://schema.org", "@type": schemaType, headline: title || "Untitled", ...(canonical ? { url: canonical } : {}) }, null, 2);

    const save = async () => {
        setSaving(true);
        const ok = await patchData({ jsonLdType: schemaType, canonical, robots });
        setSaving(false);
        setSaved(ok ? "ok" : "failed");
        setTimeout(() => setSaved(null), 2000);
    };

    return (
        <div className="flex flex-col gap-5">
            <Field label="Schema type"><Select variant="field" ariaLabel="Schema type" value={schemaType} onChange={setSchemaType} options={SCHEMA_TYPES.map((t) => ({ value: t, label: t }))} /></Field>
            {!str(data.jsonLdType) && <p className="-mt-2 text-caption-2 text-grey">Not set for this entry yet. If your site builds its own structured data, this has no effect until it reads <code className="font-mono">jsonLdType</code>.</p>}
            <Field label="Canonical URL"><input value={canonical} onChange={(e) => setCanonical(e.target.value)} placeholder="https://…" className="flow-input" /></Field>
            <Field label="Robots"><Select variant="field" ariaLabel="Robots" value={robots} onChange={setRobots} options={["index, follow", "noindex, follow", "index, nofollow", "noindex, nofollow"].map((v) => ({ value: v, label: v }))} /></Field>
            <div>
                <div className="text-caption-1 text-grey mb-2">JSON-LD preview</div>
                <pre className="rounded-xl bg-ink p-3 text-caption-2 text-lilac overflow-x-auto">{jsonLd}</pre>
            </div>
            <div className="flex items-center gap-3">
                <button type="button" onClick={save} disabled={saving} className="btn-primary h-9 px-4 text-caption-1 disabled:opacity-60">{saving ? "Saving…" : "Save schema"}</button>
                {saved && <span className={cn("text-caption-2", saved === "ok" ? "text-grey" : "text-error")}>{saved === "ok" ? "Saved" : "Could not save"}</span>}
            </div>
        </div>
    );
};

/* ---------------- Review ---------------- */
const STATUS_LABEL: Record<string, string> = { DRAFT: "Draft", IN_REVIEW: "In review", APPROVED: "Approved", SCHEDULED: "Scheduled", PUBLISHED: "Published", ARCHIVED: "Archived" };
type ReviewRow = { reviewer: string; decision: "APPROVED" | "CHANGES_REQUESTED"; note: string | null; at: string };
type SignoffRow = { id: string; action: string; actor: string; actorKind?: string; at: string; version: number | null; note: string | null; fromVersion: number | null };
type ReviewsResp = { status: string; approvalsRequired: number; approvals: number; isApproved: boolean; enforced: boolean; reviews: ReviewRow[]; history?: SignoffRow[] };

// Read-only sign-off log. Submitting for approval, approving, and publishing all
// happen from the editor's top action button now; this tab records who did what.
type AuthorInfo = { overrideId: string | null; autoName: string | null; members: { id: string; name: string }[] };

/** Pick the entry's author by hand, or leave it to the workspace setting ("Automatic"). */
const AuthorField = ({ entryId }: { entryId: string }) => {
    const [info, setInfo] = useState<AuthorInfo | null>(null);
    const [error, setError] = useState(false);

    useEffect(() => {
        let off = false;
        api<AuthorInfo>(`/entries/${entryId}/author`)
            .then((a) => !off && setInfo(a))
            .catch(() => {});
        return () => {
            off = true;
        };
    }, [entryId]);

    if (!info) return null;
    const pick = async (v: string) => {
        setError(false);
        try {
            setInfo(await api<AuthorInfo>(`/entries/${entryId}/author`, { method: "PATCH", body: JSON.stringify({ authorId: v === "auto" ? null : v }) }));
        } catch {
            setError(true);
        }
    };
    return (
        <Field label="Author">
            <Select
                variant="field"
                ariaLabel="Author"
                value={info.overrideId ?? "auto"}
                onChange={(v) => void pick(v)}
                options={[{ value: "auto", label: `Automatic (${info.autoName ?? "Unassigned"})` }, ...info.members.map((m) => ({ value: m.id, label: m.name }))]}
            />
            {error && <span className="text-caption-2 text-error">Could not change the author.</span>}
        </Field>
    );
};

const ReviewTab = ({ entryId, status }: { entryId: string; status: string; onStatus?: (s: string) => void }) => {
    const tz = useTimeZone();
    const [info, setInfo] = useState<ReviewsResp | null>(null);

    const load = useCallback(async () => {
        try {
            setInfo(await api<ReviewsResp>(`/entries/${entryId}/reviews`));
        } catch {
            /* ignore */
        }
    }, [entryId]);

    // Reload the sign-off state on mount + whenever the status changes. setInfo runs
    // after the awaited fetch (not synchronously) — the project's API-sync pattern.
    useEffect(() => {
        // eslint-disable-next-line react-hooks/set-state-in-effect
        void load();
    }, [load, status]);

    const required = info?.approvalsRequired ?? 1;
    const approvals = info?.approvals ?? 0;
    const reviews = info?.reviews ?? [];
    const showApprovals = status === "IN_REVIEW" || status === "APPROVED" || reviews.length > 0;

    return (
        <div className="flex flex-col gap-5">
            <div className="flex items-center justify-between gap-2 rounded-2xl border border-grey-light p-3 dark:border-grey-light/10">
                <span className="text-caption-1 text-grey">Status</span>
                <span className="text-title text-black dark:text-white">{STATUS_LABEL[status] ?? status}</span>
            </div>

            <AuthorField entryId={entryId} />

            {/* Sign-off progress + decisions */}
            {showApprovals && (
                <div className="rounded-2xl border border-grey-light p-3 dark:border-grey-light/10">
                    <div className="mb-2 flex items-center justify-between">
                        <span className="text-caption-1 text-grey">Approvals</span>
                        <span className={cn("text-title font-semibold", approvals >= required ? "text-success-ink" : "text-black dark:text-white")}>
                            {Math.min(approvals, required)} of {required}
                        </span>
                    </div>
                    <div className="h-1.5 w-full overflow-hidden rounded-full bg-lavender-mist dark:bg-dark-3">
                        <div className="h-full rounded-full bg-primary transition-[width] duration-300" style={{ width: `${Math.min(100, required ? (approvals / required) * 100 : 0)}%` }} />
                    </div>
                    {reviews.length > 0 && (
                        <ul className="mt-3 flex flex-col gap-2.5">
                            {reviews.map((r, i) => (
                                <li key={i} className="flex flex-col gap-0.5">
                                    <div className="flex items-center gap-2">
                                        <span className={cn("inline-flex items-center rounded-md px-1.5 py-0.5 text-[0.625rem] font-bold uppercase tracking-wide", r.decision === "APPROVED" ? "bg-success/15 text-success-ink" : "bg-warning/15 text-warning-ink")}>
                                            {r.decision === "APPROVED" ? "Approved" : "Changes"}
                                        </span>
                                        <span className="truncate text-caption-2 text-black dark:text-white">{r.reviewer}</span>
                                        <span className="ml-auto shrink-0 text-[0.6875rem] text-grey">{formatDateYear(r.at, tz)}</span>
                                    </div>
                                    {r.note && <p className="text-caption-2 text-grey">{r.note}</p>}
                                </li>
                            ))}
                        </ul>
                    )}
                </div>
            )}

            {/* Every submit, decision, publish and restore, across all review cycles. */}
            {(info?.history?.length ?? 0) > 0 && (
                <div className="rounded-2xl border border-grey-light p-3 dark:border-grey-light/10">
                    <div className="mb-2 text-caption-1 text-grey">Sign-off log</div>
                    <ul className="flex flex-col gap-2">
                        {info!.history!.map((h) => (
                            <li key={h.id} className="flex flex-col gap-0.5">
                                <div className="flex items-baseline gap-2">
                                    <span className="text-caption-2 font-semibold text-black dark:text-white">{actionLabel(h.action)}</span>
                                    {h.version != null && <span className="text-[0.6875rem] text-grey">v{h.version}</span>}
                                    <span className="ml-auto shrink-0 text-[0.6875rem] text-grey" suppressHydrationWarning>{formatDateTimeYear(h.at, tz)}</span>
                                </div>
                                <span className="text-caption-2 text-grey">
                                    <AgentMark kind={h.actorKind} />
                                    {h.actor}
                                    {h.fromVersion != null ? ` · from v${h.fromVersion}` : ""}
                                    {h.note ? ` · “${h.note}”` : ""}
                                </span>
                            </li>
                        ))}
                    </ul>
                </div>
            )}

            <p className="rounded-2xl bg-lavender-mist/50 p-3 text-caption-2 text-grey dark:bg-dark-3/40">
                Submit for approval, approve, and publish from the action button at the top of the editor. This tab is the sign-off log.
            </p>
        </div>
    );
};

/* ---------------- shared ---------------- */
const Field = ({ label, children }: { label: string; children: React.ReactNode }) => (
    <label className="flex flex-col gap-1.5">
        <span className="text-caption-1 text-grey">{label}</span>
        {children}
    </label>
);

export default RightPanel;

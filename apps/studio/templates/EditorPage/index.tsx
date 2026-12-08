"use client";

import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { createPortal } from "react-dom";
import type { Editor } from "@tiptap/react";
import Icon from "@/components/ui/Icon";
import StatusPill, { type PillStatus } from "@/components/ui/StatusPill";
import SaveStatus from "@/components/ui/SaveStatus";
import Select from "@/components/ui/Select";
import EditorCanvas from "@/components/editor/EditorCanvas";
import RightPanel from "@/components/editor/RightPanel";
import { entryText } from "@/lib/entryText";
import { LinkAssistContext, createHitsStore } from "@/components/editor/LinkAssist";
import FieldsForm, { RefTypesContext, type RefType } from "@/components/editor/FieldsForm";
import ScheduleModal from "@/components/editor/ScheduleModal";
import FixPanel from "@/components/editor/FixPanel";
import SectionEditor, { EditorStatsBar, type ComponentDef, type Section } from "@/components/editor/SectionEditor";
import { api, ApiError } from "@/lib/api";
import { useAuth } from "@/components/providers/AuthProvider";
import { usePlan } from "@/components/providers/LicenseProvider";
import { useRevealBatch } from "@/lib/useReveal";
import { cn } from "@/lib/cn";
import type { SchemaField } from "@/mocks/schema";
import { fixInternalLinks, internalNofollowLinks } from "@flowcms/shared/html";
import { RichTextTracker } from "@/lib/richTextTracker";
import { useWorkspace } from "@/lib/useWorkspace";
import { confirm } from "@/components/providers/ConfirmProvider";
import { openPreviewSync, type PreviewDraft, type PreviewSyncHandle, type PreviewSyncMessage } from "@/lib/previewSync";
import { createSnapshotStack } from "@/lib/snapshotStack";
import { EditorIcon } from "@/components/editor/EditorIcons";
import { slugify } from "@flowcms/shared/strings";
import { isEmptyBody, showsBodyEditor } from "@flowcms/shared/editor";
import { CONTENT_LIST_URL_KEY } from "@/lib/contentListUrl";
import { blocking, checkContentRules, inlineMessages, publishBlockedMessage, type ContentRules, type RuleComponents, type RuleField, type RuleIssue } from "@flowcms/shared/content-rules";
import { addCounts, emptyCounts, tidyNote, type TidyCounts } from "@flowcms/shared/tidy";
import { revealField } from "@/lib/contentRules";

/** Approval summary for an entry (GET /entries/:id/reviews). `enforced` is true only
 *  when the workspace is licensed for approval workflows. */
type ReviewInfo = { status: string; approvalsRequired: number; approvals: number; isApproved: boolean; enforced: boolean };

type ApiEntry = {
    id: string;
    title: string;
    slug: string | null;
    status: string;
    locale?: string;
    contentType: { id: string; name: string };
    data: Record<string, unknown> | null;
    // Draft-over-published overlay: a live entry with pending, not-yet-published edits.
    hasDraft?: boolean;
    draftApproved?: boolean;
    scheduledAt?: string | null;
};

/** Content type as returned by /content-types (includes the field schema). */
type ApiType = RefType & { slugPattern?: string | null; freeFormBody?: boolean; contentRules?: ContentRules | null };
/** Reusable component as returned by /content-types/components. */
type ApiComponent = { id: string; name: string; apiId: string; icon: string; fields: SchemaField[] };

const STATUS_PILL: Record<string, PillStatus> = {
    DRAFT: "draft",
    IN_REVIEW: "review",
    APPROVED: "approved",
    SCHEDULED: "scheduled",
    PUBLISHED: "live",
    ARCHIVED: "draft",
};

/**
 * Find `query` in the editor body, select it, scroll it into view and flash it.
 * Used to deep-link a specific passage (e.g. from the Content Quality audit's
 * "open this issue"). Case-insensitive; matches within a single text node (the
 * common case for a phrase). Selection-only + a CSS class, so the doc isn't
 * mutated and autosave is never triggered.
 */
const normalizeWords = (s: string) =>
    s.toLowerCase().replace(/[^a-z0-9\s']/g, " ").split(/\s+/).map((w) => w.replace(/[^a-z0-9']/g, "")).filter(Boolean);

function flashFind(editor: Editor, query: string): boolean {
    const target = normalizeWords(query);
    if (!target.length) return false;
    // Flatten the doc into words with their ProseMirror positions, so a phrase
    // matches case- and punctuation-insensitively and even across block
    // boundaries (a duplicate shingle often spans a paragraph -> heading).
    const words: { norm: string; from: number; to: number }[] = [];
    editor.state.doc.descendants((node, pos) => {
        if (node.isText && node.text) {
            const re = /\S+/g;
            let m: RegExpExecArray | null;
            while ((m = re.exec(node.text))) {
                const norm = m[0].toLowerCase().replace(/[^a-z0-9']/g, "");
                if (norm) words.push({ norm, from: pos + m.index, to: pos + m.index + m[0].length });
            }
        }
        return true;
    });
    let range: { from: number; to: number } | null = null;
    for (let i = 0; i + target.length <= words.length && !range; i++) {
        let ok = true;
        for (let j = 0; j < target.length; j++) {
            if (words[i + j].norm !== target[j]) {
                ok = false;
                break;
            }
        }
        if (ok) range = { from: words[i].from, to: words[i + target.length - 1].to };
    }
    if (!range) return false;
    editor.chain().focus().setTextSelection(range).scrollIntoView().run();
    const dom = editor.view.dom as HTMLElement;
    dom.classList.add("flash-find");
    window.setTimeout(() => dom.classList.remove("flash-find"), 2400);
    return true;
}

/**
 * Block Editor — loads a real content entry by ?id (or starts a new one for
 * ?type=), binds the TipTap canvas to its body, and saves / publishes through
 * the API. Autosaves ~1.5s after edits stop and warns before leaving with
 * unsaved work.
 */
const EditorPage = () => {
    const params = useSearchParams();
    const idParam = params.get("id");
    const typeParam = params.get("type");
    const highlightParam = params.get("highlight");
    const router = useRouter();

    // Closed by default so mobile opens to a full-width canvas; opened on mount
    // for desktop (where the panel docks beside the canvas).
    const [panelOpen, setPanelOpen] = useState(false);
    const [editor, setEditor] = useState<Editor | null>(null);
    const [entryId, setEntryId] = useState<string | null>(idParam);
    const linkAssistCtx = useMemo(() => ({ selfId: entryId ?? undefined, hits: createHitsStore() }), [entryId]);
    const [title, setTitle] = useState("Untitled");
    // Back returns to the content list as it was left (filters, sort, page).
    const [backHref, setBackHref] = useState("/content");
    useEffect(() => {
        try {
            const saved = sessionStorage.getItem(CONTENT_LIST_URL_KEY);
            // eslint-disable-next-line react-hooks/set-state-in-effect
            if (saved?.startsWith("/content")) setBackHref(saved);
        } catch {
            /* storage blocked: keep /content */
        }
    }, []);
    const [slug, setSlug] = useState("");
    const [locale, setLocale] = useState("en");
    // Slug auto-tracks the title (like the meta title) until the user edits it; once
    // they type their own slug it stops following the title. Clearing the slug
    // re-enables auto-tracking.
    const [slugEdited, setSlugEdited] = useState(false);
    // Inline slug uniqueness: a slug is valid for only one page per type + locale.
    const [slugCheck, setSlugCheck] = useState<{ status: "idle" | "checking" | "ok" | "taken"; suggestion?: string }>({ status: "idle" });
    const [status, setStatus] = useState("DRAFT");
    const [initialBody, setInitialBody] = useState<string>("");
    const [entryData, setEntryData] = useState<Record<string, unknown>>({});
    const [types, setTypes] = useState<ApiType[]>([]);
    const [components, setComponents] = useState<ApiComponent[]>([]);
    const [typeId, setTypeId] = useState<string | undefined>(typeParam ?? undefined);
    const [ready, setReady] = useState(false);
    const [saveState, setSaveState] = useState<"saved" | "dirty" | "saving">("saved");
    const [error, setError] = useState<string | null>(null);
    const [rev, setRev] = useState(0);
    // Ticks when the entry is reloaded from the server, so undo history restarts from it.
    const [histEpoch, setHistEpoch] = useState(0);
    // Draft-over-published: a live entry whose edits are staged (not yet published).
    const [hasDraft, setHasDraft] = useState(false);
    const [draftApproved, setDraftApproved] = useState(false);
    // Approval state for the primary action button (Submit for approval → Approve → Publish).
    const [review, setReview] = useState<ReviewInfo | null>(null);
    const [scheduleOpen, setScheduleOpen] = useState(false);
    const [scheduledAt, setScheduledAt] = useState<string | null>(null);
    const { can } = useAuth();
    const { has } = usePlan();

    // Two-way live link to the preview tab. `localEdits` ticks only on edits made
    // *here*, so we broadcast those to the preview; edits arriving FROM the preview
    // feed autosave (via bumpRemote) without echoing straight back.
    const [localEdits, setLocalEdits] = useState(0);
    const syncRef = useRef<PreviewSyncHandle | null>(null);
    const draftRef = useRef<PreviewDraft>({});
    // The entry id we've already loaded into state, so the load effect can skip the
    // reload that the create flow's navigation (?id=<new id>) would otherwise trigger.
    const loadedIdRef = useRef<string | null>(null);

    // Opening an entry must never save it: the editor tidying the stored HTML its
    // own way (a trailing empty paragraph, paragraphs inside list items) is not a
    // change, and after a real edit the untouched blocks keep their stored bytes.
    const body = useMemo(() => new RichTextTracker(), []);
    const bodyHtml = useCallback((e: Editor | null) => body.value(e?.getHTML()), [body]);

    /** Mark the doc dirty + tick the autosave debounce (called on every local edit). */
    const bump = useCallback(() => {
        setRev((r) => r + 1);
        setLocalEdits((n) => n + 1);
        setSaveState((s) => (s === "saving" ? s : "dirty"));
    }, []);

    /** Like bump, but for edits applied FROM the preview: keeps autosave + word
     *  count live without re-broadcasting the change back to the preview. */
    const bumpRemote = useCallback(() => {
        setRev((r) => r + 1);
        setSaveState((s) => (s === "saving" ? s : "dirty"));
    }, []);

    useEffect(() => {
        // The create flow navigates to ?id=<new id> right after POSTing, and we
        // already hold that entry in state, so skip the reload (reloading here would
        // flash the canvas and fight autosave mid-typing). Any genuine id change, or
        // going to "New Content" (no id), falls through and resets the editor.
        if (idParam && idParam === loadedIdRef.current) return;
        let cancelled = false;
        setReady(false); // unmount the canvas so it remounts with the right content
        (async () => {
            const [cts, comps] = await Promise.all([
                api<ApiType[]>("/content-types").catch(() => []),
                api<ApiComponent[]>("/content-types/components").catch(() => [] as ApiComponent[]),
            ]);
            if (cancelled) return;
            setTypes(cts);
            setComponents(comps);
            if (idParam) {
                try {
                    const e = await api<ApiEntry>(`/entries/${idParam}`);
                    if (cancelled) return;
                    setEntryId(e.id);
                    setTitle(e.title || "Untitled");
                    setSlug(e.slug ?? "");
                    setSlugEdited(!!(e.slug && e.slug.trim()));
                    setLocale(e.locale || "en");
                    setStatus(e.status);
                    setScheduledAt(e.scheduledAt ?? null);
                    setTypeId(e.contentType.id);
                    setInitialBody(typeof e.data?.body === "string" ? (e.data.body as string) : "");
                    body.load(typeof e.data?.body === "string" ? (e.data.body as string) : "");
                    setEntryData((e.data ?? {}) as Record<string, unknown>);
                    setHasDraft(!!e.hasDraft);
                    setDraftApproved(!!e.draftApproved);
                    loadedIdRef.current = e.id;
                } catch (err) {
                    if (!cancelled) setError(err instanceof ApiError ? err.message : "Could not load this entry.");
                }
            } else {
                // New Content: clear everything so a fresh, blank entry is started,
                // even when navigating here from an entry already open in the editor.
                setEntryId(null);
                setTitle("Untitled");
                setSlug("");
                setSlugEdited(false);
                setSlugCheck({ status: "idle" });
                setLocale("en");
                setStatus("DRAFT");
                setScheduledAt(null);
                setInitialBody("");
                body.load("");
                setEntryData({});
                setHasDraft(false);
                setDraftApproved(false);
                setReview(null);
                setError(null);
                setTypeId(typeParam ?? cts[0]?.id);
                loadedIdRef.current = null;
            }
            if (!cancelled) setReady(true);
        })();
        return () => {
            cancelled = true;
        };
    }, [idParam, typeParam, body]);

    const onEditorReady = useCallback((e: Editor) => {
        setEditor(e);
        body.ready(e.getHTML());
        e.on("update", () => {
            if (body.changed(e.getHTML())) bump();
        });
    }, [bump, body]);

    // Deep-link: once the editor + its content are ready, scroll to and flash the
    // passage named by ?highlight= (from the Content Quality audit's fix links).
    // The entry body loads asynchronously, so retry until the text is present
    // (a fixed delay races the fetch and silently misses on a slow load).
    useEffect(() => {
        if (!editor || !highlightParam || !ready) return;
        let tries = 0;
        const tick = () => {
            if (flashFind(editor, highlightParam)) return;
            if (++tries >= 25) return; // ~5s ceiling
            timer = window.setTimeout(tick, 200);
        };
        let timer = window.setTimeout(tick, 120);
        return () => window.clearTimeout(timer);
    }, [editor, highlightParam, ready, initialBody]);

    // Dock the side panel open on desktop; keep it closed (drawer) on mobile.
    useEffect(() => {
        // eslint-disable-next-line react-hooks/set-state-in-effect -- one-time viewport read on mount
        if (window.matchMedia("(min-width: 768px)").matches) setPanelOpen(true);
    }, []);

    // Fields of the active type, and whether it has a rich-text body (so we know
    // to mount the TipTap canvas vs. a fields-only form).
    const fields: SchemaField[] = useMemo(() => types.find((t) => t.id === typeId)?.fields ?? [], [types, typeId]);
    // A type with a slug pattern builds the slug from the content on every save
    // ("{service.slug}-{city.slug}"), so the slug is shown, not typed.
    const slugPattern = (types.find((t) => t.id === typeId)?.slugPattern ?? "").trim();
    // Dynamic-zone (section builder) field, if the type has one. Its sections are an
    // ordered array of { __component, __uid, ...fields } stored in the entry data.
    const zoneField = fields.find((f) => f.type === "DynamicZone");
    const formFields = zoneField ? fields.filter((f) => f.id !== zoneField.id) : fields;
    const sections: Section[] = zoneField && Array.isArray(entryData[zoneField.name]) ? (entryData[zoneField.name] as Section[]) : [];
    // The Body editor edits the entry's `body` key, so it appears only when that key
    // is part of the model: a type flagged as a free-form page, a type with a
    // top-level Rich text field named "body", or an entry that already holds body
    // text (so older content stays editable). Everything else, including a type with
    // no fields (tags), edits only its fields and never gets a `body` written.
    const hasBody = !zoneField && showsBodyEditor(types.find((t) => t.id === typeId), entryData);
    // Resolved component defs (apiId → {name, icon, fields}) for the section builder.
    const componentDefs = useMemo(() => {
        const map: Record<string, ComponentDef> = {};
        for (const c of components) map[c.apiId] = { apiId: c.apiId, name: c.name, icon: c.icon, fields: c.fields };
        return map;
    }, [components]);
    // apiId → sub-fields, so Component fields that reference a library component (by
    // componentApiId) render that component's fields in the form below.
    const componentFields = useMemo(() => {
        const map: Record<string, ComponentDef["fields"]> = {};
        for (const c of components) map[c.apiId] = c.fields;
        return map;
    }, [components]);
    // ── Formatting rules (set per content type) ────────────────────────────────
    // The same engine the API runs on publish, so what is listed here is what would be
    // refused there. Saving is never blocked; publish, schedule and approve are,
    // unless the type's rules say `blockPublish: false` (then they are only shown as errors).
    // Enterprise `content_rules`: without the license the stored rules do nothing here, as on the server.
    const rules = has("content_rules") ? (types.find((t) => t.id === typeId)?.contentRules ?? null) : null;
    const deferredData = useDeferredValue(entryData);
    const issues = useMemo(
        () => (rules ? checkContentRules(rules, fields as RuleField[], componentFields as RuleComponents, deferredData) : []),
        [rules, fields, componentFields, deferredData],
    );
    const [serverIssues, setServerIssues] = useState<RuleIssue[]>([]);
    const listed = issues.length ? issues : serverIssues;
    const hardIssues = blocking(issues);
    const blocksPublish = rules?.blockPublish !== false;
    const errorCount = blocking(listed).length;
    const [fixOpen, setFixOpen] = useState(false);
    const [tidyMsg, setTidyMsg] = useState<string | null>(null);
    const tidyAcc = useRef<TidyCounts>(emptyCounts());
    const tidyTimers = useRef<{ gather?: number; hide?: number }>({});
    /** A field just tidied something: gather a moment's worth into one small, non-blocking note. */
    const onTidy = useCallback((c: TidyCounts) => {
        tidyAcc.current = addCounts(tidyAcc.current, c);
        window.clearTimeout(tidyTimers.current.gather);
        tidyTimers.current.gather = window.setTimeout(() => {
            const note = tidyNote(tidyAcc.current);
            tidyAcc.current = emptyCounts();
            if (!note) return;
            setTidyMsg(note);
            window.clearTimeout(tidyTimers.current.hide);
            tidyTimers.current.hide = window.setTimeout(() => setTidyMsg(null), 6000);
        }, 500);
    }, []);
    /** Scroll to a field, open the card it sits in, and flash it. */
    const jumpTo = useCallback((path: string) => {
        revealField(path);
        window.setTimeout(() => {
            const el = Array.from(document.querySelectorAll<HTMLElement>("[data-field-path]")).find((n) => n.dataset.fieldPath === path);
            // The title and the slug live in the header, not in the field list.
            if (!el && path === "title") return void document.querySelector<HTMLElement>('input[aria-label="Title"]')?.focus();
            if (!el) return;
            el.scrollIntoView({ block: "center", behavior: "smooth" });
            el.classList.add("flow-flash");
            window.setTimeout(() => el.classList.remove("flow-flash"), 1900);
            el.querySelector<HTMLElement>("input, [contenteditable='true']")?.focus({ preventScroll: true });
        }, 180);
    }, []);
    /** Stops publish, schedule and approve while a hard rule fails: opens the list instead. */
    const blocked = (): boolean => {
        if (!blocksPublish || !hardIssues.length) return false;
        setFixOpen(true);
        setError(publishBlockedMessage(hardIssues.length));
        return true;
    };
    /** An API error into the top bar; a refusal for formatting also fills and opens the list. */
    const fail = (e: unknown, fallback: string) => {
        if (!(e instanceof ApiError)) return setError(fallback);
        const d = e.data as { issues?: RuleIssue[] } | null;
        if (Array.isArray(d?.issues) && d.issues.length) {
            setServerIssues(d.issues);
            setFixOpen(true);
        }
        setError(e.message);
    };

    // Live word count across every text field of the entry (body, sections, nested components), as the SEO panel reads it.
    const wordCount = useMemo(
        () => entryText(hasBody ? { ...entryData, body: editor?.getHTML() ?? initialBody ?? "" } : entryData).split(/\s+/).filter(Boolean).length,
        // eslint-disable-next-line react-hooks/exhaustive-deps -- rev ticks on every edit so this recomputes live
        [entryData, editor, initialBody, hasBody, rev],
    );

    const persist = useCallback(async (): Promise<string | null> => {
        // Block saving a slug that already belongs to another page (the server also
        // rejects it; this surfaces the conflict before the round-trip).
        if (slugCheck.status === "taken") {
            setError(`That slug is already in use${slugCheck.suggestion ? `. Try “${slugCheck.suggestion}”.` : "."}`);
            return null;
        }
        // Send the full field data (the backend merges it) plus the rich-text body
        // when the type has one, and the slug from its dedicated input.
        const data: Record<string, unknown> = { ...entryData };
        if (hasBody) data.body = bodyHtml(editor);
        else if (isEmptyBody(data.body)) delete data.body;
        const payload = { title, slug: slug.trim() || null, data };
        if (entryId) {
            // The PATCH response tells us whether this edit was staged as a draft
            // (live entries) so the toolbar can switch to Approve → Publish.
            const saved = await api<ApiEntry>(`/entries/${entryId}`, { method: "PATCH", body: JSON.stringify(payload) });
            setHasDraft(!!saved.hasDraft);
            setDraftApproved(!!saved.draftApproved);
            setServerIssues([]);
            const serverTidy = (saved as { tidied?: string }).tidied;
            if (serverTidy) {
                setTidyMsg(serverTidy);
                window.clearTimeout(tidyTimers.current.hide);
                tidyTimers.current.hide = window.setTimeout(() => setTidyMsg(null), 6000);
            }
            // A patterned type may have rebuilt the slug from the saved content.
            if (slugPattern && (saved.slug ?? "") !== slug) setSlug(saved.slug ?? "");
            return entryId;
        }
        if (!typeId) {
            setError("Pick a content type first.");
            return null;
        }
        const created = await api<ApiEntry>("/entries", {
            method: "POST",
            body: JSON.stringify({ contentTypeId: typeId, ...payload }),
        });
        setEntryId(created.id);
        loadedIdRef.current = created.id; // we hold this entry; skip the reload on the ?id= navigation
        router.replace(`/content/editor?id=${created.id}`);
        return created.id;
    }, [editor, entryId, title, slug, typeId, entryData, hasBody, router, slugCheck, slugPattern, bodyHtml]);

    /** Pull the approval summary so the primary button can show the right step. */
    const loadReview = useCallback(async () => {
        if (!entryId) {
            setReview(null);
            return;
        }
        try {
            setReview(await api<ReviewInfo>(`/entries/${entryId}/reviews`));
        } catch {
            /* leave as-is; the button falls back to enforced-by-default */
        }
    }, [entryId]);

    useEffect(() => {
        // eslint-disable-next-line react-hooks/set-state-in-effect -- fetch on mount; state is set after the request resolves
        void loadReview();
    }, [loadReview, status]);

    // Inline slug uniqueness (debounced). A slug is valid for only one page within a
    // content type + locale, so we ask the API as the user types and surface a
    // conflict + a free suggestion before they try to save.
    useEffect(() => {
        const s = slug.trim();
        if (!s || !typeId || slugPattern) {
            // eslint-disable-next-line react-hooks/set-state-in-effect -- reset when the slug is cleared
            setSlugCheck({ status: "idle" });
            return;
        }
        setSlugCheck((c) => (c.status === "checking" ? c : { status: "checking" }));
        let cancelled = false;
        const t = setTimeout(async () => {
            try {
                const qs = new URLSearchParams({ typeId, slug: s, locale });
                if (entryId) qs.set("excludeId", entryId);
                const r = await api<{ available: boolean; suggestion?: string }>(`/entries/slug-available?${qs.toString()}`);
                if (cancelled) return;
                // Auto mode (slug tracking the title): silently adopt the next free slug
                // (e.g. storm-damage-restoration-01) instead of asking the user. Manual
                // mode keeps the inline "already used" prompt so they choose their own.
                if (!r.available && !slugEdited && r.suggestion) {
                    setSlug(r.suggestion);
                    setSlugCheck({ status: "ok" });
                    bump();
                } else {
                    setSlugCheck(r.available ? { status: "ok" } : { status: "taken", suggestion: r.suggestion });
                }
            } catch {
                if (!cancelled) setSlugCheck({ status: "idle" }); // a transient failure shouldn't block saving
            }
        }, 400);
        return () => {
            cancelled = true;
            clearTimeout(t);
        };
    }, [slug, typeId, locale, entryId, slugEdited, bump, slugPattern]);

    /** Step 1 of a fresh page: save it and send it to a reviewer. */
    const submitForApproval = async () => {
        setSaveState("saving");
        setError(null);
        try {
            const id = await persist();
            if (!id) {
                setSaveState("dirty");
                return;
            }
            const e = await api<ApiEntry>(`/entries/${id}`, { method: "PATCH", body: JSON.stringify({ status: "IN_REVIEW" }) });
            setStatus(e.status);
            setSaveState("saved");
            await loadReview();
        } catch (e) {
            fail(e, "Couldn't submit for approval.");
            setSaveState("dirty");
        }
    };

    /** Reviewer records a decision; enough approvals flips the entry to APPROVED. */
    const decide = async (decision: "approve" | "request_changes") => {
        if (!entryId) return;
        if (decision === "approve" && blocked()) return;
        setSaveState("saving");
        setError(null);
        try {
            const r = await api<ReviewInfo>(`/entries/${entryId}/review`, { method: "POST", body: JSON.stringify({ decision }) });
            setReview(r);
            if (r.status) setStatus(r.status);
            setSaveState("saved");
        } catch (e) {
            fail(e, "Couldn't record your decision.");
            setSaveState("dirty");
        }
    };

    /** Schedule the entry to go live at `iso`: save the latest content, then move it
     *  to SCHEDULED with the chosen timestamp (the content scheduler publishes it
     *  when the time arrives). Requires publish rights + a complete, approved entry. */
    const doSchedule = async (iso: string) => {
        setScheduleOpen(false);
        if (blocked()) return;
        setSaveState("saving");
        setError(null);
        try {
            const id = await persist();
            if (!id) {
                setSaveState("dirty");
                return;
            }
            const e = await api<ApiEntry>(`/entries/${id}`, { method: "PATCH", body: JSON.stringify({ status: "SCHEDULED", scheduledAt: iso }) });
            setStatus(e.status);
            setScheduledAt(e.scheduledAt ?? iso);
            setSaveState("saved");
            await loadReview();
        } catch (e) {
            fail(e, "Couldn't schedule this content.");
            setSaveState("dirty");
        }
    };

    /** Publish an already-approved entry (no re-save, which would clear approval). */
    const publishNow = async () => {
        if (!entryId || blocked()) return;
        setSaveState("saving");
        setError(null);
        try {
            const e = await api<ApiEntry>(`/entries/${entryId}/publish`, { method: "POST" });
            setStatus(e.status);
            setSaveState("saved");
            await loadReview();
        } catch (e) {
            fail(e, "Publish failed.");
            setSaveState("dirty");
        }
    };

    const mergeEntryData = useCallback((partial: Record<string, unknown>) => setEntryData((d) => ({ ...d, ...partial })), []);

    /** Re-pull the entry (after a version restore) and reset the canvas to it. */
    const reload = useCallback(async () => {
        if (!entryId) return;
        try {
            const e = await api<ApiEntry>(`/entries/${entryId}`);
            setTitle(e.title || "Untitled");
            setSlug(e.slug ?? "");
            setSlugEdited(!!(e.slug && e.slug.trim()));
            setLocale(e.locale || "en");
            setStatus(e.status);
            setEntryData((e.data ?? {}) as Record<string, unknown>);
            setHasDraft(!!e.hasDraft);
            setDraftApproved(!!e.draftApproved);
            editor?.commands.setContent(typeof e.data?.body === "string" ? (e.data.body as string) : "");
            setSaveState("saved");
            setHistEpoch((n) => n + 1);
        } catch {
            /* ignore */
        }
    }, [entryId, editor]);

    // ── Page-level undo / redo ─────────────────────────────────────────────────
    // Snapshots of title, slug, fields and body for this session. Undo puts one back and the
    // normal autosave stores it. The rich text canvas and text inputs keep their own native undo.
    type PageSnap = { title: string; slug: string; data: Record<string, unknown>; body: string | null };
    const history = useMemo(() => createSnapshotStack<PageSnap>(50, 600), []);
    const [histTick, setHistTick] = useState(0);
    const settleNext = useRef(false);
    const snapNow = (): PageSnap => ({ title, slug, data: entryData, body: hasBody ? bodyHtml(editor) : null });
    const snapRef = useRef(snapNow);
    useEffect(() => {
        snapRef.current = snapNow;
    });
    // A fresh baseline whenever an entry is loaded or reloaded (opening, restore, discard).
    useEffect(() => {
        if (!ready || !editor && hasBody) return;
        history.reset(snapRef.current());
        // eslint-disable-next-line react-hooks/set-state-in-effect -- re-render so the Undo / Redo buttons follow the stack
        setHistTick((n) => n + 1);
    }, [ready, editor, entryId, histEpoch, history, hasBody]);
    useEffect(() => {
        if (rev === 0) return;
        if (settleNext.current) {
            settleNext.current = false;
            history.settle(snapRef.current());
        } else history.commit(snapRef.current(), Date.now());
        // eslint-disable-next-line react-hooks/set-state-in-effect -- re-render so the Undo / Redo buttons follow the stack
        setHistTick((n) => n + 1);
    }, [rev, history]);
    const applySnap = useCallback(
        (snap: PageSnap | null) => {
            if (!snap) return;
            settleNext.current = true;
            setTitle(snap.title);
            setSlug(snap.slug);
            setSlugEdited(!!snap.slug.trim());
            setEntryData(snap.data);
            if (snap.body !== null && editor && bodyHtml(editor) !== snap.body) {
                editor.commands.setContent(snap.body, { emitUpdate: false });
                body.load(snap.body, editor.getHTML());
            }
            bumpRemote();
        },
        [editor, bodyHtml, body, bumpRemote],
    );
    const undoPage = useCallback(() => applySnap(history.undo()), [applySnap, history]);
    const redoPage = useCallback(() => applySnap(history.redo()), [applySnap, history]);
    useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            if (!(e.metaKey || e.ctrlKey) || e.altKey || e.key.toLowerCase() !== "z") return;
            const t = e.target as HTMLElement | null;
            if (t?.closest("input, textarea, select, [contenteditable='true'], [contenteditable='']")) return;
            e.preventDefault();
            if (e.shiftKey) redoPage();
            else undoPage();
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [undoPage, redoPage]);
    void histTick; // re-render so the buttons follow the stack

    const save = async () => {
        setSaveState("saving");
        setError(null);
        try {
            const id = await persist();
            setSaveState(id ? "saved" : "dirty");
        } catch (e) {
            fail(e, "Save failed.");
            setSaveState("dirty");
        }
    };

    const publish = async () => {
        if (blocked()) return;
        setSaveState("saving");
        setError(null);
        try {
            const id = await persist();
            if (id) {
                const e = await api<ApiEntry>(`/entries/${id}/publish`, { method: "POST" });
                setStatus(e.status);
            }
            setSaveState("saved");
        } catch (e) {
            fail(e, "Publish failed.");
            setSaveState("dirty");
        }
    };

    const unpublish = async () => {
        if (!entryId) return;
        try {
            const e = await api<ApiEntry>(`/entries/${entryId}/unpublish`, { method: "POST" });
            setStatus(e.status);
            setHasDraft(false);
            setDraftApproved(false);
        } catch {
            /* ignore */
        }
    };

    /** Step 1 of promoting edits made to a live entry: flush the latest edits into the
     *  draft, then mark it approved so the Publish button appears. */
    const approveDraft = async () => {
        if (blocked()) return;
        setSaveState("saving");
        setError(null);
        try {
            await persist(); // ensure the newest edits are in the draft before approving
            if (!entryId) return;
            const e = await api<ApiEntry>(`/entries/${entryId}/approve-draft`, { method: "POST" });
            setHasDraft(!!e.hasDraft);
            setDraftApproved(!!e.draftApproved);
            setSaveState("saved");
        } catch (e) {
            fail(e, "Couldn't approve the changes.");
            setSaveState("dirty");
        }
    };

    /** Step 2: promote the approved draft to the live version (goes public now). */
    const publishChanges = async () => {
        if (!entryId || blocked()) return;
        setSaveState("saving");
        setError(null);
        try {
            // Don't re-save here. The draft was already flushed and approved in the
            // Approve step; a no-op PATCH would re-stage the draft and clear its
            // approval on the server, tripping the "approve before publishing" gate.
            // Any edit made after approving already ticks autosave, which flips this
            // button back to "Approve" — so when this runs the draft is approved.
            const e = await api<ApiEntry>(`/entries/${entryId}/publish`, { method: "POST" });
            setStatus(e.status);
            setHasDraft(false);
            setDraftApproved(false);
            setSaveState("saved");
        } catch (e) {
            fail(e, "Publish failed.");
            setSaveState("dirty");
        }
    };

    /** Throw away staged edits and revert the editor to the live version. */
    const discardDraft = async () => {
        if (!entryId) return;
        if (!(await confirm({ title: "Discard changes?", message: "The draft goes back to the live page. Your current draft stays in version history.", confirmLabel: "Discard", tone: "danger" }))) return;
        try {
            await api(`/entries/${entryId}/discard-draft`, { method: "POST" });
            setHasDraft(false);
            setDraftApproved(false);
            await reload();
        } catch (e) {
            fail(e, "Couldn't discard the draft.");
        }
    };

    // Links to the site's own pages that carry rel="nofollow" (an older editor added
    // it to every link): warn, and offer to remove it from all of them at once.
    const siteUrl = useWorkspace()?.siteUrl;
    const richStrings = (v: unknown): string[] => (typeof v === "string" ? [v] : Array.isArray(v) ? v.flatMap(richStrings) : v && typeof v === "object" ? Object.values(v).flatMap(richStrings) : []);
    // `rev` ticks on every edit, so this follows the body as it is typed.
    const nofollowCount = useMemo(
        () => [...richStrings(entryData), hasBody ? bodyHtml(editor) : ""].reduce((n, h) => n + internalNofollowLinks(h, siteUrl).length, 0),
        // eslint-disable-next-line react-hooks/exhaustive-deps -- rev stands in for the editor's content
        [entryData, hasBody, editor, siteUrl, rev, ready],
    );
    const removeNofollow = () => {
        const fix = (v: unknown): unknown => (typeof v === "string" ? fixInternalLinks(v, siteUrl) : Array.isArray(v) ? v.map(fix) : v && typeof v === "object" ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fix(x)])) : v);
        setEntryData(fix(entryData) as Record<string, unknown>);
        if (hasBody && editor) {
            const fixed = fixInternalLinks(bodyHtml(editor), siteUrl);
            editor.commands.setContent(fixed, { emitUpdate: false });
            body.load(fixed, editor.getHTML());
        }
        bump();
    };

    /** Open a live page preview in a new tab. Opens the tab synchronously (so the
     *  browser doesn't block it), saves the latest content, then points the tab at
     *  the preview route. If the save fails we still preview the last-saved version
     *  of an existing entry rather than closing the tab into nothing. */
    const openPreview = async () => {
        const w = window.open("", "_blank");
        let previewId = entryId;
        try {
            previewId = (await persist()) ?? entryId;
        } catch (e) {
            fail(e, "Couldn't save before preview.");
        }
        if (!w) return;
        if (previewId) w.location.href = `${window.location.origin}/preview?id=${previewId}`;
        else w.close();
    };

    /** Silent debounced autosave — keeps work safe without nagging on transient
     *  failures (manual Save/Publish still surface errors). Won't create an empty
     *  throwaway draft for a brand-new, untouched entry. */
    const autosave = useCallback(async () => {
        if (saveState === "saving") return;
        const html = bodyHtml(editor);
        if (!entryId) {
            const pristine =
                (!title || title === "Untitled") &&
                (!html || html === "<p></p>") &&
                !slug.trim() &&
                Object.keys(entryData).length === 0;
            if (!typeId || pristine) return;
        }
        setSaveState("saving");
        try {
            const id = await persist();
            setSaveState(id ? "saved" : "dirty");
        } catch {
            setSaveState("dirty");
        }
    }, [saveState, editor, entryId, title, slug, typeId, entryData, persist, bodyHtml]);

    const autosaveRef = useRef(autosave);
    useEffect(() => {
        autosaveRef.current = autosave;
    }, [autosave]);

    // Re-armed on every edit (rev ticks): saves ~1.5s after typing stops.
    useEffect(() => {
        if (rev === 0) return;
        const t = setTimeout(() => void autosaveRef.current(), 1500);
        return () => clearTimeout(t);
    }, [rev]);

    /** Apply a live draft pushed from the preview tab (the user is editing the page
     *  in place). Updates fields without re-broadcasting; bumpRemote feeds autosave. */
    const applyRemoteDraft = useCallback((draft: PreviewDraft) => {
        if (draft.title !== undefined) setTitle(draft.title || "Untitled");
        if (draft.slug !== undefined) {
            setSlug(draft.slug ?? "");
            setSlugEdited(!!(draft.slug && draft.slug.trim()));
        }
        if (draft.data) {
            const { body: incoming, ...rest } = draft.data as Record<string, unknown>;
            setEntryData(rest);
            // Push a new body into TipTap silently (emitUpdate:false → no echo loop).
            if (typeof incoming === "string" && editor && bodyHtml(editor) !== incoming) {
                editor.commands.setContent(incoming, { emitUpdate: false });
                body.load(incoming, editor.getHTML());
            }
        }
        bumpRemote();
    }, [editor, bumpRemote, bodyHtml, body]);

    // Keep the message handler current without re-opening the channel on every edit.
    const onSync = useRef<(m: PreviewSyncMessage) => void>(() => {});
    useEffect(() => {
        onSync.current = (msg) => {
            if (msg.kind === "hello") syncRef.current?.post({ kind: "draft", from: "editor", draft: draftRef.current });
            else if (msg.kind === "draft") applyRemoteDraft(msg.draft);
            else if (msg.kind === "saved") void reload();
        };
    }, [applyRemoteDraft, reload]);

    // Open the live channel once we have an entry id; greet the preview so a freshly
    // opened preview tab immediately receives the current unsaved draft.
    useEffect(() => {
        if (!entryId) return;
        const handle = openPreviewSync(entryId, "editor", (m) => onSync.current(m));
        syncRef.current = handle;
        handle?.post({ kind: "hello", from: "editor" });
        return () => {
            handle?.close();
            syncRef.current = null;
        };
    }, [entryId]);

    /** The open text with the body editor's latest HTML, for the similarity badge's live check. */
    const liveData = useCallback(() => (hasBody ? { ...entryData, body: bodyHtml(editor) } : entryData), [hasBody, entryData, editor, bodyHtml]);

    // Keep the outgoing snapshot fresh for the preview channel (runs after each
    // render, so the next broadcast / hello reply carries the latest title + data).
    useEffect(() => {
        draftRef.current = {
            title,
            slug,
            status,
            data: hasBody ? { ...entryData, body: bodyHtml(editor) } : entryData,
        };
    });

    // Stream local edits to the preview (localEdits ticks only on edits made here).
    useEffect(() => {
        if (localEdits === 0) return;
        syncRef.current?.post({ kind: "draft", from: "editor", draft: draftRef.current });
    }, [localEdits]);

    // Guard against losing unsaved work on tab close / refresh / hard navigation.
    useEffect(() => {
        const handler = (e: BeforeUnloadEvent) => {
            if (saveState !== "saved") {
                e.preventDefault();
                e.returnValue = "";
            }
        };
        window.addEventListener("beforeunload", handler);
        return () => window.removeEventListener("beforeunload", handler);
    }, [saveState]);


    // Reveal the editor surface (canvas + side panel) once it's ready.
    const bodyScope = useRef<HTMLDivElement>(null);
    useRevealBatch(bodyScope, ".reveal-up", [ready]);

    return (
        // Content types for every Reference picker: the form's and the sections'.
        <RefTypesContext.Provider value={types}>
        <LinkAssistContext.Provider value={linkAssistCtx}>
        <div className="-mx-4 -my-8 md:-mx-6 xl:-mx-8 flex flex-col h-[calc(100vh-5rem)]">
            {/* Editor top bar */}
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 min-h-16 shrink-0 px-4 py-2 md:flex-nowrap md:py-0 md:h-16 border-b border-grey-light bg-surface dark:bg-dark-1 dark:border-grey-light/10">
                <Link
                    href={backHref}
                    aria-label="Back to content"
                    className="p-2 rounded-lg text-grey transition-colors hover:bg-lavender-mist hover:text-primary dark:hover:bg-dark-3"
                >
                    <Icon className="fill-current" name="arrow-left" />
                </Link>

                <div className="min-w-0 grow">
                    <input
                        value={title}
                        onChange={(e) => {
                            const t = e.target.value;
                            setTitle(t);
                            // Auto-fill the slug from the title until the user customizes it.
                            if (!slugEdited) setSlug(slugify(t));
                            bump();
                        }}
                        placeholder="Untitled"
                        aria-label="Title"
                        className="w-full max-w-xl truncate bg-transparent text-title font-semibold text-black outline-none dark:text-white"
                    />
                    <div className="flex items-center gap-2 text-caption-2 text-grey">
                        <StatusPill status={STATUS_PILL[status] ?? "draft"} />
                        {entryId && <SaveStatus state={saveState} />}
                        {status === "PUBLISHED" && hasDraft && (
                            <span className={cn("inline-flex items-center rounded-md px-1.5 py-0.5 text-[0.625rem] font-bold uppercase tracking-wide", draftApproved ? "bg-success/15 text-success-ink" : "bg-warning/15 text-warning-ink")}>
                                {draftApproved ? "Approved · ready to publish" : "Unpublished changes"}
                            </span>
                        )}
                        {!entryId && typeId && (
                            <Select
                                ariaLabel="Content type"
                                value={typeId}
                                onChange={setTypeId}
                                options={types.map((t) => ({ value: t.id, label: t.name }))}
                            />
                        )}
                        {listed.length > 0 && (
                            <button
                                type="button"
                                onClick={() => setFixOpen((v) => !v)}
                                className={cn("rounded-md px-1.5 py-0.5 text-[0.6875rem] font-semibold transition-colors", errorCount ? "bg-error/10 text-error hover:bg-error/20" : "bg-warning/15 text-warning-ink hover:bg-warning/25")}
                            >
                                {!errorCount ? `${listed.length} to look at` : blocksPublish ? `${errorCount} to fix before publishing` : `${errorCount} error${errorCount === 1 ? "" : "s"}`}
                            </button>
                        )}
                        {error && <span className="text-error">· {error}</span>}
                    </div>
                </div>

                <div data-tour="editor-actions" className="flex flex-wrap items-center justify-end gap-1.5 ml-auto md:flex-nowrap md:gap-2">
                    <button type="button" onClick={undoPage} disabled={!history.canUndo()} className="btn-ghost btn-md disabled:opacity-40" title="Undo (Ctrl/Cmd+Z)" aria-label="Undo page change">
                        <EditorIcon name="undo" className="h-4 w-4" />
                    </button>
                    <button type="button" onClick={redoPage} disabled={!history.canRedo()} className="btn-ghost btn-md disabled:opacity-40" title="Redo (Shift+Ctrl/Cmd+Z)" aria-label="Redo page change">
                        <EditorIcon name="redo" className="h-4 w-4" />
                    </button>
                    <button type="button" onClick={openPreview} className="btn-ghost btn-md" title="Open live preview">
                        <Icon className="h-4 w-4 fill-current" name="eye" />
                        <span className="hidden sm:inline">Preview</span>
                    </button>
                    {(() => {
                        // Primary action reflects the approval state machine + the user's role:
                        //   fresh draft → Submit for approval (everyone)
                        //   in review   → Approve / Request changes (reviewers) · greyed Publish (others)
                        //   approved    → Publish (reviewers AND editors)
                        //   published   → Unpublish (reviewers) · draft overlay keeps Approve → Publish
                        const canPublish = can("content.publish"); // reviewer = publisher
                        const canUpdate = can("content.update");
                        const enforced = review?.enforced ?? true; // assume enforced until we know
                        const greyed = "btn-secondary btn-md opacity-50 cursor-not-allowed";

                        if (status === "PUBLISHED" && hasDraft) {
                            return (
                                <>
                                    {canUpdate && (
                                        <button type="button" onClick={discardDraft} className="btn-ghost btn-md" title="Discard unpublished changes">
                                            Discard changes
                                        </button>
                                    )}
                                    {draftApproved ? (
                                        <button type="button" onClick={publishChanges} disabled={saveState === "saving"} className="btn-primary btn-md disabled:opacity-60">
                                            Publish changes
                                        </button>
                                    ) : canPublish ? (
                                        <button type="button" onClick={approveDraft} disabled={saveState === "saving"} className="btn-secondary btn-md disabled:opacity-60">
                                            Approve
                                        </button>
                                    ) : (
                                        <button type="button" disabled className={greyed} title="A reviewer must approve these changes first">
                                            Publish changes
                                        </button>
                                    )}
                                </>
                            );
                        }
                        if (status === "PUBLISHED") {
                            return canPublish ? (
                                <button type="button" onClick={unpublish} className="btn-secondary btn-md">
                                    Unpublish
                                </button>
                            ) : null;
                        }
                        if (status === "IN_REVIEW") {
                            return canPublish ? (
                                <>
                                    <button type="button" onClick={() => decide("request_changes")} className="btn-ghost btn-md">
                                        Request changes
                                    </button>
                                    <button type="button" onClick={() => decide("approve")} disabled={saveState === "saving"} className="btn-primary btn-md disabled:opacity-60">
                                        Approve
                                    </button>
                                </>
                            ) : (
                                <button type="button" disabled className={greyed} title="Submitted — awaiting a reviewer's approval">
                                    Publish
                                </button>
                            );
                        }
                        if (status === "APPROVED" || status === "SCHEDULED") {
                            return canPublish || canUpdate ? (
                                <button type="button" onClick={publishNow} disabled={saveState === "saving"} className="btn-primary btn-md disabled:opacity-60">
                                    Publish
                                </button>
                            ) : (
                                <button type="button" disabled className={greyed}>
                                    Publish
                                </button>
                            );
                        }
                        // DRAFT
                        if (!enforced) {
                            return canPublish ? (
                                <button type="button" onClick={publish} className="btn-secondary btn-md">
                                    Publish
                                </button>
                            ) : (
                                <button type="button" disabled className={greyed} title="Only a publisher can publish">
                                    Publish
                                </button>
                            );
                        }
                        return (
                            <button type="button" onClick={submitForApproval} disabled={saveState === "saving"} className="btn-primary btn-md disabled:opacity-60">
                                Submit for approval
                            </button>
                        );
                    })()}
                    {/* Schedule publish — available to publishers once the entry can go
                        live (approved, already scheduled, or — when approvals aren't
                        enforced — a draft). Sets the entry to SCHEDULED at the chosen time. */}
                    {entryId && can("content.publish") && status !== "PUBLISHED" && (status === "APPROVED" || status === "SCHEDULED" || (status === "DRAFT" && review?.enforced === false)) && (
                        <button type="button" onClick={() => setScheduleOpen(true)} className="btn-ghost btn-md" title="Schedule publish">
                            <Icon className="h-4 w-4 fill-current" name="calendar" />
                            <span className="hidden sm:inline">{status === "SCHEDULED" ? "Reschedule" : "Schedule"}</span>
                        </button>
                    )}
                    <button
                        type="button"
                        onClick={save}
                        disabled={saveState !== "dirty" || slugCheck.status === "taken"}
                        className="btn-primary btn-md min-w-[4.75rem] disabled:opacity-45"
                        title={slugCheck.status === "taken" ? "Fix the duplicate slug to save" : saveState === "saved" ? "All changes saved" : "Save changes"}
                    >
                        Save
                    </button>
                    <button
                        type="button"
                        onClick={() => setPanelOpen((v) => !v)}
                        aria-label="Toggle panel"
                        aria-pressed={panelOpen}
                        className={cn(
                            "flex h-9 w-9 items-center justify-center rounded-xl border transition-colors shrink-0",
                            panelOpen
                                ? "border-primary text-primary"
                                : "border-grey-light text-grey hover:text-primary dark:border-grey-light/10",
                        )}
                    >
                        <Icon className="fill-current" name="grid" />
                    </button>
                </div>
            </div>

            {/* Body: canvas + panel. overflow-x-clip + the docked panel's shrink-0
                keep the tools panel on-screen no matter how wide a field's content
                is (the canvas column shrinks via min-w-0 instead of overflowing). */}
            <div ref={bodyScope} className="relative flex grow min-h-0 overflow-x-clip">
                <div className="reveal-up flex grow min-w-0 flex-col bg-gradient-to-br from-lavender-mist/70 via-white to-purple-100/40 dark:from-dark-2 dark:via-dark-1 dark:to-dark-2/80">
                    <div className="grow overflow-y-auto scrollbar-thin px-3 sm:px-5">
                    {ready ? (
                        <div className="flex w-full min-w-0 flex-col gap-4 py-6">
                            {/* Slug — the page's URL path. Validated inline to be unique
                                per content type + locale (one slug, one page). */}
                            <label className="flex flex-col gap-1.5">
                                <span className="text-caption-1 text-grey">Slug</span>
                                <input
                                    value={slug}
                                    onChange={(e) => {
                                        const v = e.target.value;
                                        setSlug(v);
                                        // Editing the slug stops it tracking the title; clearing it resumes.
                                        setSlugEdited(v.trim() !== "");
                                        bump();
                                    }}
                                    placeholder={slugPattern ? "built when you save" : "page-url-slug"}
                                    aria-label="Slug"
                                    aria-invalid={slugCheck.status === "taken"}
                                    readOnly={!!slugPattern}
                                    className={cn("flow-input font-mono", slugCheck.status === "taken" && "!border-error focus:!border-error", slugPattern && "opacity-70")}
                                />
                                {slugPattern && (
                                    <span className="text-caption-2 text-grey">
                                        Built from <code className="rounded bg-lavender-mist px-1 py-0.5 text-[0.6875rem] text-primary dark:bg-dark-3 dark:text-lilac">{slugPattern}</code> on every save.
                                    </span>
                                )}
                                {slugCheck.status === "checking" && <span className="text-caption-2 text-grey">Checking availability…</span>}
                                {slugCheck.status === "ok" && <span className="text-caption-2 text-success-ink">This slug is available.</span>}
                                {slugCheck.status === "taken" && (
                                    <span className="flex flex-wrap items-center gap-1.5 text-caption-2 text-error">
                                        This slug is already used by another page. Choose a different one.
                                        {slugCheck.suggestion && (
                                            <button
                                                type="button"
                                                onClick={() => {
                                                    setSlug(slugCheck.suggestion!);
                                                    bump();
                                                }}
                                                className="font-semibold text-primary underline-offset-2 hover:underline dark:text-lilac"
                                            >
                                                Use “{slugCheck.suggestion}”
                                            </button>
                                        )}
                                    </span>
                                )}
                            </label>

                            {/* Schema-driven fields (Text, Number, components…) — the
                                dynamic-zone field is rendered as sections below. */}
                            {nofollowCount > 0 && (
                                <div role="alert" className="mb-4 flex items-start justify-between gap-4 rounded-xl border border-warning/40 bg-warning/[0.08] p-3.5">
                                    <span className="text-caption-2 leading-relaxed text-black dark:text-white">
                                        {nofollowCount} link{nofollowCount === 1 ? "" : "s"} to your own site {nofollowCount === 1 ? "is" : "are"} marked nofollow, which tells
                                        search engines not to follow {nofollowCount === 1 ? "it" : "them"}. Links to your own pages should not be.
                                    </span>
                                    <button type="button" onClick={removeNofollow} className="btn-secondary btn-sm shrink-0">Remove nofollow</button>
                                </div>
                            )}
                            {tidyMsg &&
                                createPortal(
                                    <div role="status" aria-live="polite" className="fixed bottom-6 left-1/2 z-[60] -translate-x-1/2 rounded-full border border-primary/20 bg-white px-4 py-2 text-caption-1 font-medium text-primary shadow-[0_0.75rem_2rem_rgba(26,26,46,0.16)] dark:bg-dark-2 dark:text-lilac">
                                        {tidyMsg}
                                    </div>,
                                    document.body,
                                )}
                            {fixOpen && listed.length > 0 && <FixPanel issues={listed} blocksPublish={blocksPublish} onJump={jumpTo} onClose={() => setFixOpen(false)} />}
                            <FieldsForm
                                fields={formFields}
                                data={entryData}
                                components={componentFields}
                                rules={rules}
                                errors={inlineMessages(blocking(listed))}
                                warnings={inlineMessages(listed.filter((i) => i.level === "warn"))}
                                onTidy={onTidy}
                                onChange={(d) => {
                                    setEntryData(d);
                                    bump();
                                }}
                            />

                            {/* Section builder (DynamicZone) — Hero / Main Content / … */}
                            {zoneField && (
                                <SectionEditor
                                    sections={sections}
                                    components={componentDefs}
                                    allowed={zoneField.allowedComponents}
                                    onChange={(next) => {
                                        setEntryData({ ...entryData, [zoneField.name]: next });
                                        bump();
                                    }}
                                />
                            )}

                            {/* Rich-text body — only for types that define one. */}
                            {hasBody && (
                                <div data-tour="editor-canvas" className="flex flex-col gap-1.5">
                                    {fields.length > 0 && <span className="text-caption-1 text-grey">Body</span>}
                                    <EditorCanvas onReady={onEditorReady} initialContent={initialBody} />
                                </div>
                            )}
                        </div>
                    ) : (
                        <div className="grid h-full place-items-center">
                            <div className="h-8 w-8 animate-spin rounded-full border-[3px] border-lavender-mist border-t-primary" />
                        </div>
                    )}
                    </div>
                    {ready && <EditorStatsBar words={wordCount} />}
                </div>

                {/* Mobile backdrop for the slide-over panel. */}
                {panelOpen && (
                    <div
                        className="fixed inset-0 z-40 bg-ink/30 backdrop-blur-sm md:hidden"
                        onClick={() => setPanelOpen(false)}
                        aria-hidden
                    />
                )}

                {/* Tools panel: a slide-over drawer below md, a docked column on md+. */}
                <aside
                    className={cn(
                        "bg-surface overflow-hidden dark:bg-dark-1 md:shrink-0",
                        "fixed inset-y-0 right-0 z-50 w-[min(22rem,calc(100vw-2.5rem))] border-l border-grey-light shadow-[0_0_2.5rem_rgba(26,26,46,0.20)] transition-transform duration-300 dark:border-grey-light/10",
                        panelOpen ? "translate-x-0" : "translate-x-full",
                        "md:static md:z-auto md:translate-x-0 md:shadow-none md:transition-[width] md:duration-300",
                        panelOpen ? "md:w-[22rem]" : "md:w-0",
                    )}
                >
                    <div className="flex h-full w-[min(22rem,calc(100vw-2.5rem))] flex-col md:w-[22rem]">
                        {/* Mobile-only header with a close control. */}
                        <div className="flex h-12 shrink-0 items-center justify-between border-b border-grey-light px-3 md:hidden dark:border-grey-light/10">
                            <span className="text-title font-semibold text-black dark:text-white">Tools</span>
                            <button
                                type="button"
                                onClick={() => setPanelOpen(false)}
                                aria-label="Close panel"
                                className="rounded-lg p-2 text-grey transition-colors hover:bg-lavender-mist hover:text-primary dark:hover:bg-dark-3"
                            >
                                <Icon className="fill-current" name="close" />
                            </button>
                        </div>
                        <div className="min-h-0 grow">
                            {/* Keyed on load: the panel's tabs read their fields once on mount, so
                                they must mount after the entry has arrived, not before. */}
                            <RightPanel
                                key={`${entryId}:${ready}`}
                                entryId={entryId}
                                editor={editor}
                                title={title}
                                data={entryData}
                                status={status}
                                onReload={reload}
                                onStatus={setStatus}
                                onData={mergeEntryData}
                                getDraft={liveData}
                                tick={rev}
                            />
                        </div>
                    </div>
                </aside>
            </div>

            <ScheduleModal open={scheduleOpen} value={status === "SCHEDULED" ? scheduledAt : null} onClose={() => setScheduleOpen(false)} onSchedule={(_label, iso) => void doSchedule(iso)} />
        </div>
        </LinkAssistContext.Provider>
        </RefTypesContext.Provider>
    );
};

export default EditorPage;
